// Self-check for the pure helpers in lib.js (run: node extension/test/selftest.mjs).
// lib.js is a plain script loaded into background/content/panel pages, so it
// is evaluated here in a VM with a stubbed chrome object.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const src = readFileSync(new URL("../lib.js", import.meta.url), "utf8");
const sandbox = {
  chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } },
  URL,
  console,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const { mprSlugify, mprParsePence, mprDeriveHeuristics, mprMergeExtractions, mprChatCompletionsUrl, mprParseModelJson, mprGetBrandCache } = sandbox;

// slugify
assert.equal(mprSlugify("Tesco Finest Mince Pies 12 x 100g"), "tesco-finest-mince-pies-12-x-100g");
assert.equal(mprSlugify("  Héllo — Wörld!  "), "hello-world");
assert.equal(mprSlugify("M&S"), "m-s");
assert.equal(mprSlugify(""), "");
assert.equal(mprSlugify("x".repeat(80)).length, 64);

// pence parsing
assert.equal(mprParsePence("3.50", "GBP"), 350);
assert.equal(mprParsePence("£4.25"), 425);
assert.equal(mprParsePence("2.99", "EUR"), null); // not GBP
assert.equal(mprParsePence("350"), null); // bare integer: ambiguous
assert.equal(mprParsePence("", "GBP"), null);
assert.equal(mprParsePence(null), null);

// heuristic derivation from a fake scraping
const raw = {
  url: "https://www.tesco.com/p/mince-pies",
  title: "Tesco | Products",
  jsonLd: [{ name: "Finest Traditional Mince Pies", brand: "Tesco", image: "https://cdn.example/p.jpg", price: "3.50", priceCurrency: "GBP", description: "Twelve mince pies." }],
  meta: { "og:title": "Tesco | Products", "og:image": "", "product:price:amount": "", "product:price:currency": "", "og:description": "" },
  images: ["https://cdn.example/p.jpg"],
  priceCandidates: ["£3.50"],
  packHint: "12 pack",
  text: "Finest Traditional Mince Pies 12 pack £3.50",
};
const d = mprDeriveHeuristics(raw);
assert.equal(d.displayName, "Finest Traditional Mince Pies");
assert.equal(d.brandName, "Tesco");
assert.equal(d.priceInPence, 350);
assert.equal(d.imageUrl, "https://cdn.example/p.jpg");
assert.equal(d.pieId, "finest-traditional-mince-pies");

// brand guessed from hostname when nothing structured says otherwise
const noBrand = mprDeriveHeuristics({ ...raw, jsonLd: [], meta: {}, title: "" });
assert.equal(noBrand.brandName, "Tesco"); // tesco.com -> Tesco
assert.equal(mprGuessBrandFromHostSafe("https://www.waitrose.com/shop/x"), "Waitrose");

// AI overlay: wins where usable, ignores junk, coerces numeric strings
const merged = mprMergeExtractions(d, {
  display_name: "Tesco Finest Traditional Mince Pies 12 x 100g",
  brand_name: "Tesco",
  pack_count: "12",
  price_in_pence: 350,
  image_url: "https://cdn.example/big.jpg",
  is_mince_pie: true,
  confidence: 0.97,
  summary: "A 12-pack of mince pies.",
});
assert.equal(merged.displayName, "Tesco Finest Traditional Mince Pies 12 x 100g");
assert.equal(merged.packCount, 12);
assert.equal(merged.pieId, "tesco-finest-traditional-mince-pies-12-x-100g");
assert.equal(merged.isMincePie, true);
const junk = mprMergeExtractions(d, { display_name: "", pack_count: "lots", price_in_pence: null, image_url: "notaurl" });
assert.equal(junk.displayName, d.displayName);
assert.equal(junk.packCount, null);
assert.equal(junk.imageUrl, d.imageUrl);

// AI endpoint URL normalisation
assert.equal(mprChatCompletionsUrl("https://api.openai.com/v1"), "https://api.openai.com/v1/chat/completions");
assert.equal(mprChatCompletionsUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1/chat/completions");
assert.equal(mprChatCompletionsUrl("http://localhost:11434/v1/chat/completions"), "http://localhost:11434/v1/chat/completions");
assert.throws(() => mprChatCompletionsUrl(""));

// model output parsing: bare, fenced, prose-wrapped
// (objects come from the VM realm, so compare by serialised form)
const j = (v) => JSON.stringify(v);
assert.equal(j(mprParseModelJson('{"ok": true}')), j({ ok: true }));
assert.equal(j(mprParseModelJson('```json\n{"ok": true}\n```')), j({ ok: true }));
assert.equal(j(mprParseModelJson('Sure! {"ok": true} hope that helps')), j({ ok: true }));
assert.throws(() => mprParseModelJson("not json at all"));

function mprGuessBrandFromHostSafe(url) {
  return sandbox.mprGuessBrandFromHost(url);
}

// brand cache: the empty shape when nothing has been refreshed yet
// (the VM stub's storage is empty)
const emptyCache = await mprGetBrandCache();
assert.equal(emptyCache.brands.length, 0);
assert.equal(emptyCache.fetchedAt, 0);
assert.equal(emptyCache.error, "");

console.log("all lib.js self-tests passed");