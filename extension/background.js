"use strict";

// Background event page: optional AI extraction via a configured
// OpenAI-compatible endpoint, and image downloads for the import step.

const MPR_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

// The toolbar button has no popup of its own: it toggles the side panel,
// which lives in Firefox's sidebar (View -> Sidebar -> Mince Pie Rank).
chrome.action.onClicked.addListener(() => chrome.sidebarAction.toggle());

function mprBuildAiMessages(raw, brands) {
  const systemLines = [
    "You extract structured product data from scraped retail web pages for a mince pie ranking website.",
    "Decide whether the page is selling a mince pie product, and extract its details.",
    "Reply with a single JSON object and nothing else, with exactly these fields:",
    "{",
    '  "is_mince_pie": boolean,        // true if the product is (or contains) mince pies',
    "  \"confidence\": number,           // 0 to 1, confidence in is_mince_pie",
    '  "display_name": string,         // full product name as sold',
    '  "brand_name": string,           // the maker of the pie: for own-brand products use the retailer\'s brand (e.g. "Tesco", "M&S"), otherwise the manufacturer',
    '  "pack_count": number|null,      // number of individual pies in the pack',
    '  "price_in_pence": number|null,  // pack price in GBP pence as a whole number (350 = £3.50)',
    '  "image_url": string|null,       // best direct URL to a product photo',
    '  "summary": string               // one sentence describing the product',
    "}",
    "Rules: prices are GBP pence as whole numbers; use null for anything genuinely unknown.",
  ];
  if (brands && brands.length) {
    const names = brands.map((b) => (b && (b.name || b.id)) || "").filter(Boolean);
    const shown = names.slice(0, 60); // keep the prompt bounded on big brand lists
    systemLines.push(
      "The site already has these brands: " +
        shown.map((n) => JSON.stringify(n)).join(", ") +
        (names.length > shown.length ? ", and " + (names.length - shown.length) + " more" : "") +
        ". If the product is from one of these makers, use the exact name from this list for brand_name (the site matches brands by name); otherwise use the manufacturer or the retailer's own brand."
    );
  }
  const system = systemLines.join("\n");

  const user = JSON.stringify({
    url: raw.url,
    title: raw.title,
    jsonLd: raw.jsonLd,
    meta: raw.meta,
    priceCandidates: raw.priceCandidates,
    packHint: raw.packHint,
    text: String(raw.text || "").slice(0, 6000),
  }).slice(0, 14000);

  return [
    { role: "system", content: system },
    { role: "user", content: "Scraped page data:\n" + user },
  ];
}

async function mprCallAi(settings, messages) {
  const url = mprChatCompletionsUrl(settings.aiBaseUrl);
  const headers = { "Content-Type": "application/json" };
  if (settings.aiApiKey) headers.Authorization = "Bearer " + settings.aiApiKey;
  const base = { model: settings.aiModel, messages, temperature: 0 };

  const post = (body) =>
    fetch(url, { method: "POST", headers, body: JSON.stringify(body) }).catch((e) => {
      throw new Error("could not reach the AI endpoint: " + e.message);
    });

  let res = await post(Object.assign({}, base, { response_format: { type: "json_object" } }));
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // Some OpenAI-compatible servers reject response_format; retry once without it.
    if (res.status >= 400 && /response_format|json_object/i.test(text)) {
      res = await post(base);
    }
    if (!res.ok) {
      const text2 = await res.text().catch(() => "");
      throw new Error("AI endpoint returned " + res.status + ": " + text2.slice(0, 300));
    }
  }

  const data = await res.json().catch(() => {
    throw new Error("AI endpoint returned invalid JSON");
  });
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new Error("AI endpoint returned no content");
  return mprParseModelJson(content);
}

function mprBytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function mprFetchImage(url) {
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: "no usable image URL" };
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "image/*" } });
  } catch (e) {
    return { ok: false, error: "could not download the image: " + e.message };
  }
  if (!res.ok) return { ok: false, error: "image download failed with HTTP " + res.status };
  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim();
  if (contentType && !contentType.startsWith("image/")) {
    return { ok: false, error: "image URL returned " + contentType + ", not an image" };
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0) return { ok: false, error: "image was empty" };
  if (buf.byteLength > MPR_MAX_IMAGE_BYTES) return { ok: false, error: "image is larger than 8MB" };
  return {
    ok: true,
    dataUrl: "data:" + (contentType || "image/jpeg") + ";base64," + mprBytesToBase64(new Uint8Array(buf)),
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg && msg.type === "mpr-ai-extract") {
        const settings = await mprGetSettings();
        if (!settings.aiEnabled) throw new Error("AI extraction is not enabled (extension settings)");
        const cache = await mprGetBrandCache(); // empty until refreshed from the site
        sendResponse({ ok: true, ai: await mprCallAi(settings, mprBuildAiMessages(msg.raw, cache.brands)) });
      } else if (msg && msg.type === "mpr-fetch-image") {
        sendResponse(await mprFetchImage(msg.url));
      } else if (msg && msg.type === "mpr-ai-test") {
        const settings = await mprGetSettings();
        await mprCallAi(settings, [
          { role: "system", content: 'Reply with the JSON object {"ok": true} and nothing else.' },
          { role: "user", content: "ping" },
        ]);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e) });
    }
  })();
  return true; // async response
});