"use strict";

// Content script with three roles:
//  - on retailer pages: answer "mpr-extract" messages from the side panel
//    with everything scrapable from the page
//  - on the configured site's /admin/makerpies?mprext=import page: run the
//    import the side panel queued via chrome.storage. Submitting from a tab
//    on the site itself keeps the session cookie and the site's
//    cross-origin protection happy, which a direct extension POST would not.
//  - on the configured site's ?mprext=refresh page: cache the site's brand
//    list (same-origin fetch) for the background page's AI prompt.

(async function main() {
  const settings = await mprGetSettings();
  let siteHost = "";
  try {
    siteHost = new URL(settings.siteUrl).hostname;
  } catch (e) {
    siteHost = "";
  }

  if (siteHost && location.hostname === siteHost) {
    const marker = new URLSearchParams(location.search).get("mprext");
    if (marker === "import") await mprRunImport();
    else if (marker === "refresh") await mprRefreshBrands();
    return;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "mpr-extract") sendResponse(mprExtractPage());
  });
})();

// ---------------------------------------------------------------- extraction

function mprExtractPage() {
  return {
    url: location.href,
    title: document.title || "",
    jsonLd: mprJsonLdProducts(),
    meta: mprMetaTags(),
    priceCandidates: mprPriceCandidates(),
    images: mprPageImages(),
    packHint: mprPackHint(),
    text: (document.body ? document.body.innerText : "").replace(/\n{3,}/g, "\n\n").slice(0, 8000),
  };
}

function mprJsonLdProducts() {
  const products = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try {
      data = JSON.parse(script.textContent);
    } catch (e) {
      continue;
    }
    mprWalkJsonLd(data, products);
  }
  return products.slice(0, 3).map(mprSimplifyProduct);
}

function mprWalkJsonLd(node, products) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) mprWalkJsonLd(item, products);
    return;
  }
  const type = node["@type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((t) => /Product$/i.test(String(t)))) products.push(node);
  if (node["@graph"]) mprWalkJsonLd(node["@graph"], products);
}

function mprSimplifyProduct(p) {
  const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
  const brand = p.brand && typeof p.brand === "object" ? p.brand.name : p.brand;
  return {
    name: typeof p.name === "string" ? p.name : "",
    description: typeof p.description === "string" ? p.description.slice(0, 500) : "",
    brand: typeof brand === "string" ? brand : "",
    image: mprFirstJsonLdValue(p.image),
    price: offer ? mprFirstJsonLdValue(offer.price) : "",
    priceCurrency: offer ? mprFirstJsonLdValue(offer.priceCurrency) : "",
  };
}

// JSON-LD fields turn up as strings, arrays of strings or {@id: ...} objects.
function mprFirstJsonLdValue(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length) return mprFirstJsonLdValue(v[0]);
  if (v && typeof v === "object") return mprFirstJsonLdValue(v["@id"] || v.contentUrl || v.url || v.value || "");
  return v == null ? "" : String(v);
}

function mprMetaTags() {
  const names = [
    "og:title", "og:image", "og:description",
    "product:price:amount", "og:price:amount", "product:price:currency", "og:price:currency",
  ];
  const out = {};
  for (const name of names) out[name] = "";
  for (const el of document.querySelectorAll("meta")) {
    const name = (el.getAttribute("name") || el.getAttribute("property") || "").toLowerCase();
    if (name in out && el.content) out[name] = el.content;
  }
  const priceEl = document.querySelector('[itemprop="price"]');
  if (priceEl) out["itemprop:price"] = priceEl.content || priceEl.textContent.trim();
  const nameEl = document.querySelector('[itemprop="name"]');
  if (nameEl) out["itemprop:name"] = (nameEl.content || nameEl.textContent || "").trim();
  return out;
}

function mprPriceCandidates() {
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('[class*="price" i], [id*="price" i]')) {
    if (el.children.length > 3) continue; // page containers, not price snippets
    const text = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (text && /£|\d/.test(text) && !seen.has(text)) {
      seen.add(text);
      out.push(text);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function mprPageImages() {
  const out = [];
  const push = (url) => {
    if (!url || out.includes(url)) return;
    try {
      out.push(new URL(url, location.href).href);
    } catch (e) {
      /* unparsable URL, skip */
    }
  };
  const imgs = Array.from(document.images)
    .map((img) => ({
      url: img.currentSrc || img.src,
      area: (img.currentWidth || img.naturalWidth || 0) * (img.currentHeight || img.naturalHeight || 0),
    }))
    .filter((x) => x.url && x.area >= 100 * 100)
    .sort((a, b) => b.area - a.area);
  for (const x of imgs.slice(0, 6)) push(x.url);
  return out;
}

function mprPackHint() {
  const text = (document.body ? document.body.innerText : "").slice(0, 4000);
  const m = text.match(/\d+\s*(?:[x×]\s*|[\s-])?(?:pack|pk\b|pieces?)/i);
  return m ? m[0].trim() : "";
}

// ------------------------------------------------------------------- import

function mprShowBanner(what) {
  const el = document.createElement("div");
  el.style.cssText = [
    "position:fixed", "top:0", "left:0", "right:0", "z-index:2147483647",
    "padding:10px 16px", "font:14px/1.4 system-ui,sans-serif",
    "background:#1c2733", "color:#fff", "box-shadow:0 2px 8px rgba(0,0,0,.4)",
    "display:flex", "gap:12px", "align-items:center", "flex-wrap:wrap",
  ].join(";");
  const status = document.createElement("span");
  const actions = document.createElement("span");
  el.append(status, actions);
  document.documentElement.appendChild(el);

  return {
    status(text) {
      el.style.background = "#1c2733";
      status.textContent = "🥧 Mince Pie Rank: " + text;
    },
    done(name, adminUrl, pieUrl) {
      el.style.background = "#1e7e34";
      status.textContent = "";
      const link = (href, label) => {
        const a = document.createElement("a");
        a.href = href;
        a.textContent = label;
        a.style.cssText = "color:#fff;text-decoration:underline";
        return a;
      };
      status.append(
        '🥧 Added "' + name + '" to Mince Pie Rank! ',
        link(adminUrl, "Edit pie"),
        " · ",
        link(pieUrl, "View pie")
      );
    },
    error(message, retry) {
      el.style.background = "#b02a37";
      status.textContent = "🥧 Mince Pie Rank " + (what || "import") + " failed: " + message;
      if (retry) {
        const btn = document.createElement("button");
        btn.textContent = "Retry";
        btn.style.cssText = "margin-left:12px;padding:2px 10px;cursor:pointer";
        btn.addEventListener("click", retry);
        actions.append(btn);
      }
    },
  };
}

function mprClearImportParam() {
  const url = new URL(location.href);
  url.searchParams.delete("mprext");
  history.replaceState(null, "", url);
}

function mprDataUrlToFile(dataUrl, name) {
  const comma = dataUrl.indexOf(",");
  const mime = (dataUrl.slice(5, comma).match(/^([^;]+)/) || [])[1] || "image/jpeg";
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], name, { type: mime });
}

function mprExtForMime(mime) {
  if (/png/i.test(mime)) return ".png";
  if (/webp/i.test(mime)) return ".webp";
  if (/gif/i.test(mime)) return ".gif";
  return ".jpg";
}

// The pie form needs an existing brand id; create the brand when the
// extracted one doesn't exist yet.
async function mprEnsureBrand(payload) {
  const listBrands = async () => {
    const res = await fetch("/admin/brands", {
      headers: { Accepts: "application/json" }, // the site's JSON switch, oddly named
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error("could not load the brand list (HTTP " + res.status + ")");
    return res.json();
  };

  const wantSlug = payload.brandSlug || mprSlugify(payload.brandName);
  const wantName = payload.brandName.trim().toLowerCase();
  // The JSON endpoint emits lowercase field names (generated.Brand json tags).
  const existing = (await listBrands()).find(
    (b) => b.id === wantSlug || String(b.name || "").trim().toLowerCase() === wantName
  );
  if (existing) return existing.id;

  const created = await fetch("/admin/brands/new", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: payload.brandName.trim(), id: wantSlug, website: "" }),
  });
  if (created.ok && created.redirected && new URL(created.url).pathname.startsWith("/admin/brands/")) {
    return wantSlug;
  }
  if (created.status === 400) {
    // Slug may have been taken between listing and creating: re-check.
    const found = (await listBrands()).find((b) => b.id === wantSlug);
    if (found) return found.id;
  }
  throw new Error(
    'could not create the brand "' + payload.brandName + '" (slug "' + wantSlug +
    '") — create it on the admin brands page if this keeps happening'
  );
}

async function mprRunImport() {
  const banner = mprShowBanner();

  const stored = await chrome.storage.local.get(MPR_PENDING_KEY);
  const payload = stored[MPR_PENDING_KEY];
  if (!payload) {
    mprClearImportParam(); // nothing queued (manual visit, or already imported)
    return;
  }

  // A signed-out or non-admin visitor gets a 403 with no form at all.
  if (!document.querySelector('form[action="/admin/makerpies"]')) {
    banner.error(
      "this doesn't look like the admin pies page — sign in as an admin, then press Retry",
      () => location.reload()
    );
    return;
  }

  try {
    banner.status("Checking brand…");
    const makerid = await mprEnsureBrand(payload);

    banner.status("Downloading the pie image…");
    const img = payload.imageUrl
      ? await mprSend({ type: "mpr-fetch-image", url: payload.imageUrl })
      : { ok: false, error: "the preview had no image URL" };
    if (!img.ok) {
      throw new Error("image: " + img.error + (payload.imageUrl ? " (" + payload.imageUrl + ")" : ""));
    }
    const mime = img.dataUrl.slice(5, img.dataUrl.indexOf(",")).split(";")[0];

    const fd = new FormData();
    fd.append("year", String(payload.year));
    fd.append("makerid", makerid);
    fd.append("id", payload.pieId);
    fd.append("displayname", payload.displayName);
    if (payload.fresh) fd.append("fresh", "true"); // the site reads unticked checkboxes as absent
    if (payload.validated) fd.append("validated", "true");
    fd.append("web_link", payload.webLink || payload.sourceUrl || "");
    if (payload.packCount) fd.append("pack_count", String(payload.packCount));
    if (payload.priceInPence != null) fd.append("pack_price_in_pence", String(payload.priceInPence));
    fd.append("img", mprDataUrlToFile(img.dataUrl, payload.pieId + mprExtForMime(mime)));

    banner.status("Creating the pie…");
    const res = await fetch("/admin/makerpies", { method: "POST", body: fd, credentials: "same-origin" });
    if (res.status === 403) throw new Error("the site said no — you need to be signed in as an admin");
    if (res.status === 500) throw new Error("HTTP 500 — a pie with that id may already exist for this brand/year");

    const finalUrl = new URL(res.url);
    if (res.ok && res.redirected && /^\/admin\/makerpies\/[^/]+$/.test(finalUrl.pathname)) {
      const oid = finalUrl.pathname.split("/").pop();
      banner.done(
        payload.displayName,
        finalUrl.origin + "/admin/makerpies/" + oid,
        finalUrl.origin + "/years/" + payload.year + "/brands/" + makerid + "/" + payload.pieId
      );
      chrome.storage.local.remove(MPR_PENDING_KEY);
      mprClearImportParam();
      return;
    }

    // Validation failures re-render the pies page with the problems listed.
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    const problems = Array.from(doc.querySelectorAll(".alert-danger"))
      .map((el) => el.textContent.trim())
      .join("; ");
    throw new Error(problems || "HTTP " + res.status);
  } catch (e) {
    banner.error(e.message || String(e), () => location.reload());
  }
}

// Cache the site's brand list for the AI prompt. The options page's
// "Refresh from site" button opens this page (?mprext=refresh) so the fetch
// runs same-origin with the session cookie; a failed refresh keeps the
// previous cache and only records the error.
async function mprRefreshBrands() {
  const banner = mprShowBanner("brand refresh");
  try {
    const res = await fetch("/admin/brands", {
      headers: { Accepts: "application/json" }, // the site's JSON switch, oddly named
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error("HTTP " + res.status + " — sign in as an admin, then press Retry");
    const brands = await res.json();
    if (!Array.isArray(brands)) {
      throw new Error("the site didn't return the brand list — sign in as an admin, then press Retry");
    }
    await chrome.storage.local.set({ [MPR_BRANDS_KEY]: { brands, fetchedAt: Date.now(), error: "" } });
    mprClearImportParam(); // done: a reload shouldn't refresh again
    banner.status("cached " + brands.length + " brand" + (brands.length === 1 ? "" : "s") + " from the site — you can close this tab");
  } catch (e) {
    const prev = await mprGetBrandCache();
    await chrome.storage.local.set({
      [MPR_BRANDS_KEY]: { brands: prev.brands, fetchedAt: prev.fetchedAt, error: e.message || String(e) },
    });
    banner.error(e.message || String(e), () => location.reload());
  }
}