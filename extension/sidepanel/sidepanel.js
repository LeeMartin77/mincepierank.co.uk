"use strict";

// Side panel: extract the active tab's page, optionally refine it with the
// configured AI endpoint, show an editable preview, and hand the result to
// the site's admin page for submission.

const $ = (id) => document.getElementById(id);

let lastRaw = null;

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  if (kind) el.dataset.kind = kind;
  else delete el.dataset.kind;
}

function setWarn(text) {
  const el = $("warn");
  if (text) {
    el.textContent = text;
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

function fillForm(d, settings) {
  $("displayName").value = d.displayName || "";
  $("brandName").value = d.brandName || "";
  $("brandSlug").value = mprSlugify(d.brandName);
  $("year").value = settings.defaultYear || new Date().getFullYear();
  $("price").value = d.priceInPence != null ? (d.priceInPence / 100).toFixed(2) : "";
  $("packCount").value = d.packCount != null ? d.packCount : "";
  $("pieId").value = d.pieId || "";
  $("imageUrl").value = d.imageUrl || "";
  $("webLink").value = d.webLink || "";
  $("fresh").checked = false;
  $("validated").checked = false;
  updatePreview();
}

function updatePreview() {
  const img = $("preview");
  const url = $("imageUrl").value.trim();
  if (url) {
    img.src = url;
    img.hidden = false;
  } else {
    img.removeAttribute("src");
    img.hidden = true;
  }
}

async function load() {
  setStatus("Looking at the page…");
  setWarn("");
  $("add").disabled = false;

  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (e) {
    setStatus("Could not find the current tab.", "err");
    return;
  }
  if (!tab || tab.id == null) {
    setStatus("Could not find the current tab.", "err");
    return;
  }

  let raw;
  try {
    raw = await chrome.tabs.sendMessage(tab.id, { type: "mpr-extract" });
  } catch (e) {
    setStatus("Can't reach the page — reload it (or open a product page) and press Re-extract.", "err");
    return;
  }
  if (!raw || !raw.url) {
    setStatus("That page has nothing to extract.", "err");
    return;
  }
  lastRaw = raw;

  const settings = await mprGetSettings();
  fillForm(mprDeriveHeuristics(raw), settings);

  if (!settings.aiEnabled) {
    setStatus("Extracted from the page. AI refinement is off — enable it in settings (⚙) for better results.");
    return;
  }

  setStatus("Asking " + (settings.aiModel || "the AI") + " to make sense of the page…");
  try {
    const res = await mprSend({ type: "mpr-ai-extract", raw });
    if (res && res.ok) {
      const merged = mprMergeExtractions(mprDeriveHeuristics(raw), res.ai);
      fillForm(merged, settings);
      setStatus("Extracted and refined with AI (" + (settings.aiModel || "") + ").");
      if (merged.isMincePie === false) {
        const pct = merged.confidence != null ? " (" + Math.round(merged.confidence * 100) + "% confidence)" : "";
        setWarn("This doesn't look like a mince pie" + pct + ". You can still add it if you disagree.");
      }
    } else {
      setStatus("Extracted from the page, but AI refinement failed: " + ((res && res.error) || "no response"), "warn");
      setWarn("Showing plain page heuristics — check the fields before adding.");
    }
  } catch (e) {
    setStatus("Extracted from the page, but AI refinement failed: " + e.message, "warn");
    setWarn("Showing plain page heuristics — check the fields before adding.");
  }
}

function priceInputToPence(value) {
  const num = parseFloat(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

$("pie-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();

  const settings = await mprGetSettings();
  const payload = {
    displayName: $("displayName").value.trim(),
    brandName: $("brandName").value.trim(),
    brandSlug: mprSlugify($("brandSlug").value) || mprSlugify($("brandName").value),
    year: parseInt($("year").value, 10),
    priceInPence: priceInputToPence($("price").value),
    packCount: $("packCount").value ? parseInt($("packCount").value, 10) : null,
    pieId: mprSlugify($("pieId").value) || mprSlugify($("displayName").value),
    imageUrl: $("imageUrl").value.trim(),
    webLink: $("webLink").value.trim(),
    fresh: $("fresh").checked,
    validated: $("validated").checked,
    sourceUrl: lastRaw ? lastRaw.url : "",
    createdAt: new Date().toISOString(),
  };

  if (!payload.displayName) return setStatus("Display name is required.", "err");
  if (!payload.brandName) return setStatus("Brand is required.", "err");
  if (!Number.isInteger(payload.year) || payload.year < 2000) return setStatus("Year looks wrong.", "err");
  if (!payload.pieId) return setStatus("Pie id slug is empty — check the display name.", "err");
  if (!payload.imageUrl) return setStatus("An image URL is required — the site needs a pie photo.", "err");

  const btn = $("add");
  btn.disabled = true;
  setStatus("Handing off to Mince Pie Rank…");
  try {
    await chrome.storage.local.set({ [MPR_PENDING_KEY]: payload });
    const target =
      String(settings.siteUrl || "https://mincepierank.co.uk").replace(/\/+$/, "") +
      "/admin/makerpies?mprext=import";
    await chrome.tabs.create({ url: target });
    setStatus("Opened the Mince Pie Rank admin page — watch the banner at the top of that tab. You can close this panel.");
  } catch (e) {
    setStatus("Could not start the import: " + e.message, "err");
    btn.disabled = false;
  }
});

$("reextract").addEventListener("click", load);
$("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("brandName").addEventListener("input", () => {
  $("brandSlug").value = mprSlugify($("brandName").value);
});
$("displayName").addEventListener("input", () => {
  $("pieId").value = mprSlugify($("displayName").value);
});
$("imageUrl").addEventListener("change", updatePreview);

load();