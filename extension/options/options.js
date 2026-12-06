"use strict";

const $ = (id) => document.getElementById(id);

function readForm() {
  return {
    aiEnabled: $("aiEnabled").checked,
    aiBaseUrl: $("aiBaseUrl").value.trim(),
    aiApiKey: $("aiApiKey").value.trim(),
    aiModel: $("aiModel").value.trim(),
    siteUrl: $("siteUrl").value.trim() || "https://mincepierank.co.uk",
    defaultYear: parseInt($("defaultYear").value, 10) || new Date().getFullYear(),
  };
}

async function load() {
  const s = await mprGetSettings();
  $("aiEnabled").checked = !!s.aiEnabled;
  $("aiBaseUrl").value = s.aiBaseUrl || "";
  $("aiApiKey").value = s.aiApiKey || "";
  $("aiModel").value = s.aiModel || "";
  $("siteUrl").value = s.siteUrl || "";
  $("defaultYear").value = s.defaultYear || new Date().getFullYear();
}

$("save").addEventListener("click", async () => {
  await mprSaveSettings(readForm());
  $("msg").textContent = "Saved.";
});

$("test").addEventListener("click", async () => {
  $("msg").textContent = "Testing…";
  // Save first so the test uses exactly what's in the form.
  await mprSaveSettings(readForm());
  try {
    const res = await mprSend({ type: "mpr-ai-test" });
    $("msg").textContent =
      res && res.ok ? "AI endpoint works." : "AI test failed: " + ((res && res.error) || "no response");
  } catch (e) {
    $("msg").textContent = "AI test failed: " + e.message;
  }
});

// "5 min ago"-style age for the brand cache line.
function mprRelTime(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return new Date(ts).toLocaleDateString();
}

async function renderBrands() {
  const c = await mprGetBrandCache();
  let text = c.brands.length
    ? c.brands.length + (c.brands.length === 1 ? " brand" : " brands") +
      " loaded from local storage (refreshed " + mprRelTime(c.fetchedAt) + ")"
    : "No brands loaded from local storage yet";
  if (c.error) text += " — last refresh failed: " + c.error;
  $("brandInfo").textContent = text + ".";
}

$("refreshBrands").addEventListener("click", async () => {
  const site = ($("siteUrl").value.trim() || "https://mincepierank.co.uk").replace(/\/+$/, "");
  await chrome.tabs.create({ url: site + "/admin/brands?mprext=refresh" });
});

// The refresh tab writes the cache when it finishes; update the count live.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && MPR_BRANDS_KEY in changes) renderBrands();
});

load();
renderBrands();