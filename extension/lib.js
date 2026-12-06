"use strict";

// Shared helpers for the Mince Pie Rank extension. Loaded into the
// background event page, content scripts, the side panel and the options
// page, so it must not reference any DOM or chrome API at load time.

const MPR_DEFAULT_SETTINGS = {
  siteUrl: "https://mincepierank.co.uk",
  defaultYear: new Date().getFullYear(),
  aiEnabled: false,
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "gpt-4o-mini",
};

const MPR_SETTINGS_KEY = "mprSettings";
const MPR_PENDING_KEY = "mprPendingImport";
const MPR_BRANDS_KEY = "mprBrands";

async function mprGetSettings() {
  try {
    const stored = await chrome.storage.local.get(MPR_SETTINGS_KEY);
    return Object.assign({}, MPR_DEFAULT_SETTINGS, stored[MPR_SETTINGS_KEY] || {});
  } catch (e) {
    return Object.assign({}, MPR_DEFAULT_SETTINGS);
  }
}

async function mprSaveSettings(settings) {
  await chrome.storage.local.set({ [MPR_SETTINGS_KEY]: settings });
}

// The AI prompt is given the site's existing brands so the model reuses
// their exact names. A content script on the site fills the cache (a
// same-origin fetch of the brand JSON, signed in); shape:
// { brands: [{id, name, website}], fetchedAt: ms, error: "" }.
async function mprGetBrandCache() {
  try {
    const stored = await chrome.storage.local.get(MPR_BRANDS_KEY);
    const c = stored[MPR_BRANDS_KEY] || {};
    return {
      brands: Array.isArray(c.brands) ? c.brands : [],
      fetchedAt: c.fetchedAt || 0,
      error: c.error || "",
    };
  } catch (e) {
    return { brands: [], fetchedAt: 0, error: "" };
  }
}

// chrome.runtime.sendMessage as a promise.
function mprSend(msg) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      });
    } catch (e) {
      reject(e);
    }
  });
}

// Lowercase, dash-separated slug, safe for pie ids and brand ids (the site
// requires brand ids to match ^[a-z0-9][a-z0-9-]{0,63}$).
function mprSlugify(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

// "£3.50", "3.50", 3.5 -> pence as an integer, or null when the value is
// missing, not GBP, or too ambiguous to trust (e.g. a bare "350").
function mprParsePence(value, currency) {
  if (value == null || value === "") return null;
  const s = String(value);
  const num = parseFloat(s.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(num)) return null;
  if (currency && !/GBP|£/i.test(String(currency))) return null;
  const looksLikePounds = /GBP|£/i.test(String(currency || "")) || s.includes("£") || s.includes(".");
  if (!looksLikePounds) return null;
  return Math.round(num * 100);
}

// Best-guess pie fields from a raw page scraping, before any AI help.
function mprDeriveHeuristics(raw) {
  const meta = raw.meta || {};
  const product = (raw.jsonLd && raw.jsonLd[0]) || null;
  const d = {
    displayName:
      (product && product.name) || meta["og:title"] || meta["itemprop:name"] || raw.title || "",
    brandName: (product && product.brand) || mprGuessBrandFromHost(raw.url),
    packCount: null,
    priceInPence: mprParsePence(
      meta["product:price:amount"] || meta["og:price:amount"] || meta["itemprop:price"] || (product && product.price) || "",
      meta["product:price:currency"] || meta["og:price:currency"] || (product && product.priceCurrency) || ""
    ),
    imageUrl: (raw.images && raw.images[0]) || (product && product.image) || meta["og:image"] || "",
    webLink: raw.url || "",
    summary: (product && product.description) || meta["og:description"] || "",
    isMincePie: null,
    confidence: null,
  };
  d.pieId = mprSlugify(d.displayName);
  return d;
}

// Own-brand products are usually the retailer's own brand, so guess from
// the hostname when the page carries no structured brand.
function mprGuessBrandFromHost(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const parts = host.split(".");
    const label = parts.length > 1 ? parts[parts.length - 2] : host;
    return label.charAt(0).toUpperCase() + label.slice(1);
  } catch (e) {
    return "";
  }
}

// Overlay AI-extracted values on the heuristic guesses; AI wins wherever it
// produced something usable. Numbers may arrive as strings from some models.
function mprMergeExtractions(d, ai) {
  const out = Object.assign({}, d);
  if (!ai || typeof ai !== "object") return out;
  if (typeof ai.display_name === "string" && ai.display_name.trim()) out.displayName = ai.display_name.trim();
  if (typeof ai.brand_name === "string" && ai.brand_name.trim()) out.brandName = ai.brand_name.trim();
  const pack = Number(ai.pack_count);
  if (Number.isFinite(pack) && pack > 0) out.packCount = Math.round(pack);
  // Number(null) is 0, so guard against null before coercing.
  if (ai.price_in_pence != null) {
    const price = Number(ai.price_in_pence);
    if (Number.isFinite(price) && price >= 0) out.priceInPence = Math.round(price);
  }
  if (typeof ai.image_url === "string" && /^https?:\/\//i.test(ai.image_url)) out.imageUrl = ai.image_url;
  if (typeof ai.summary === "string" && ai.summary.trim()) out.summary = ai.summary.trim();
  if (typeof ai.is_mince_pie === "boolean") out.isMincePie = ai.is_mince_pie;
  const conf = Number(ai.confidence);
  if (Number.isFinite(conf)) out.confidence = conf;
  out.pieId = mprSlugify(out.displayName);
  return out;
}

// OpenAI-compatible endpoints are configured by base URL (".../v1") or by
// full chat-completions URL; both are accepted.
function mprChatCompletionsUrl(baseUrl) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("AI base URL is not configured");
  if (/\/chat\/completions$/.test(base)) return base;
  return base + "/chat/completions";
}

// Model output is usually bare JSON but sometimes arrives fenced or wrapped
// in prose, so fall back to the outermost braces.
function mprParseModelJson(text) {
  const cleaned = String(text)
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("AI response was not valid JSON");
  }
}