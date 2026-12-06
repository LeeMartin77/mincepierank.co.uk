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

load();