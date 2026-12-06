// E2E test: real headless Firefox running the real extension, against the
// mock site + mock AI endpoint in mockserver.mjs.
//
// Prereqs: firefox on PATH (or $FIREFOX), a geckodriver binary ($GECKODRIVER),
// and the extension packed as an xpi ($XPI) — see run.sh.
//
// Hard-won environment facts this file depends on (Firefox 153 ESR +
// geckodriver 0.37):
//  - Marionette scripts are function bodies: they need an explicit `return`.
//  - Extension pages are addressed by moz-extension://<uuid>/..., where the
//    uuid is per-install (pref extensions.webextensions.uuids), NOT the
//    add-on id. Read it from the Marionette chrome context.
//  - Navigating to moz-extension:// only works with pageLoadStrategy "none"
//    and geckodriver's --allow-system-access.
//  - Window switching is the W3C route POST /session/{id}/window (the old
//    /switch/window route 405s).
//  - POST /session/{id}/window/new creates a tab but does NOT move the
//    current context — switch to the new handle before navigating it.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startMockServer } from "./mockserver.mjs";

const GECKODRIVER = process.env.GECKODRIVER || "/tmp/opencode/geckodriver";
const EXT_ID = "scraper@mincepierank.co.uk";
const XPI = process.env.XPI || "/tmp/opencode/mpr-ext.xpi";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const ts = () => "+" + Math.round((Date.now() - t0) / 100) / 10 + "s";
const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log(ts() + " " + (cond ? "PASS  " : "FAIL  ") + name + (cond || extra === undefined ? "" : "  :: " + JSON.stringify(extra)));
}

async function waitFor(fn, timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(200);
  }
}

async function main() {
  const mock = await startMockServer({ port: 0 });
  const base = mock.base;

  // --- profile with the extension preinstalled (unsigned, auto-enabled)
  const profile = mkdtempSync(path.join(tmpdir(), "mpr-ff-"));
  mkdirSync(path.join(profile, "extensions"), { recursive: true });
  writeFileSync(
    path.join(profile, "user.js"),
    [
      'user_pref("xpinstall.signatures.required", false);',
      'user_pref("extensions.autoDisableScopes", 0);',
      'user_pref("app.update.enabled", false);',
      'user_pref("datareporting.healthreport.uploadEnabled", false);',
      "",
    ].join("\n")
  );
  // Firefox only picks up profile-dir xpi files named after the add-on id.
  copyFileSync(XPI, path.join(profile, "extensions", EXT_ID + ".xpi"));

  // --- geckodriver
  // --allow-system-access lets Marionette navigate to privileged URLs
  // (moz-extension://), which the test needs to drive extension pages.
  const gdLog = openSync("/tmp/opencode/geckodriver.log", "a");
  // detached so we can kill the whole process group (geckodriver + Firefox)
  // on any exit path — an orphaned headless Firefox spins a core forever.
  const gd = spawn(GECKODRIVER, ["--port", "4445", "--allow-system-access"], {
    stdio: ["ignore", "ignore", gdLog],
    detached: true,
  });
  process.on("exit", () => {
    try {
      process.kill(-gd.pid, "SIGKILL");
    } catch {
      try {
        gd.kill("SIGKILL");
      } catch {}
    }
  });
  if (!(await waitFor(() => fetch("http://127.0.0.1:4445/status").then((r) => r.ok).catch(() => false)))) {
    console.error("geckodriver did not start; log tail:\n" + readFileSync("/tmp/opencode/geckodriver.log", "utf8").split("\n").slice(-5).join("\n"));
    process.exit(1);
  }
  const wd = (method, p, body) =>
    fetch("http://127.0.0.1:4445" + p, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90000),
    })
      .catch((e) => {
        throw new Error(`wd call ${method} ${p} failed: ${e.name}: ${e.message}`);
      })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(method + " " + p + " -> " + r.status + " " + JSON.stringify(j));
        return j.value !== undefined ? j.value : j;
      });

  const { sessionId: sid } = await wd("POST", "/session", {
    capabilities: {
      alwaysMatch: {
        // moz-extension:// navigation hangs under the default strategy.
        pageLoadStrategy: "none",
        // geckodriver 0.37 mangles moz:firefoxOptions.profile, so hand the
        // profile to Firefox directly via -profile.
        "moz:firefoxOptions": { args: ["-headless", "-no-remote", "-profile", profile] },
      },
      firstMatch: [{}],
    },
  });

  // --- the extension's moz-extension UUID (per-install, not the add-on id)
  let extUuid = null;
  for (let i = 0; i < 30 && !extUuid; i++) {
    try {
      await wd("POST", `/session/${sid}/moz/context`, { context: "chrome" });
      extUuid = await wd("POST", `/session/${sid}/execute/sync`, {
        script:
          'const pbi = Components.classes["@mozilla.org/preferences-service;1"]' +
          ".getService(Components.interfaces.nsIPrefBranch);" +
          'const map = JSON.parse(pbi.getCharPref("extensions.webextensions.uuids"));' +
          `return map[${JSON.stringify(EXT_ID)}] || null;`,
        args: [],
      });
    } catch {
      // pref not written yet — retry
    }
    if (!extUuid) await sleep(400);
  }
  await wd("POST", `/session/${sid}/moz/context`, { context: "content" });
  if (!extUuid) throw new Error("could not read the extension's moz-extension UUID");
  const extUrl = (p) => `moz-extension://${extUuid}${p}`;

  // Run a script in the chrome (privileged) context, e.g. to steer tabs.
  const chromeExec = async (script) => {
    await wd("POST", `/session/${sid}/moz/context`, { context: "chrome" });
    try {
      return await wd("POST", `/session/${sid}/execute/sync`, { script, args: [] });
    } finally {
      await wd("POST", `/session/${sid}/moz/context`, { context: "content" });
    }
  };

  const switchTo = (h) => wd("POST", `/session/${sid}/window`, { handle: h });
  async function newTab(url) {
    const { handle } = await wd("POST", `/session/${sid}/window/new`, { type: "tab" });
    await switchTo(handle); // /window/new does not move the current context
    await wd("POST", `/session/${sid}/url`, { url });
    // Verify the tab really navigated — switching to a just-created tab can
    // race, in which case the navigate went to the previous context.
    // Compare on the path only: the import page rewrites its own URL
    // (history.replaceState drops ?mprext) once it has run.
    const base0 = url.split("?")[0];
    for (let i = 0; i < 25; i++) {
      const loc = await exec(handle, "return location.href;");
      if ((loc || "").startsWith(base0)) return handle;
      if (i === 10) await wd("POST", `/session/${sid}/url`, { url }); // retry once
      await sleep(200);
    }
    throw new Error("newTab: tab " + handle + " never navigated to " + url);
  }
  async function exec(h, script) {
    await switchTo(h);
    return wd("POST", `/session/${sid}/execute/sync`, { script, args: [] });
  }
  // Run an async snippet in a tab: stash the settled result on window.__r.
  async function evalAsync(h, expr, timeoutMs = 25000) {
    await switchTo(h);
    await wd("POST", `/session/${sid}/execute/sync`, {
      script:
        "window.__r = undefined; (async () => { try { window.__r = { ok: true, v: await (async () => { " +
        expr +
        " })() }; } catch (e) { window.__r = { ok: false, e: String((e && e.message) || e) }; } })();",
      args: [],
    });
    const t0 = Date.now();
    for (;;) {
      const r = await exec(h, "return window.__r === undefined ? null : window.__r;");
      if (r) return r;
      if (Date.now() - t0 > timeoutMs) throw new Error("evalAsync timed out");
      await sleep(100);
    }
  }
  async function pollBanner(h, timeoutMs = 20000) {
    const t0 = Date.now();
    let last = null;
    for (;;) {
      const text = await exec(
        h,
        'return (() => { const el = Array.from(document.querySelectorAll("div")).find(d => getComputedStyle(d).position === "fixed" && (d.textContent || "").includes("Mince Pie Rank")); return el ? el.textContent : null; })();'
      );
      if (text) {
        last = text;
        // the banner shows intermediate statuses first — wait for a terminal one
        if (/Added "|import failed/.test(text)) return text;
      }
      if (Date.now() - t0 > timeoutMs) return last;
      await sleep(200);
    }
  }

  try {
    // 1. the extension actually loaded (poll: the tab may still be loading)
    const optionsTab = await newTab(extUrl("/options/options.html"));
    let title = null;
    for (let i = 0; i < 50; i++) {
      title = await exec(optionsTab, "return document.title;");
      if (/Mince Pie Rank/.test(title || "")) break;
      await sleep(200);
    }
    check("extension loads (options page reachable)", /Mince Pie Rank/.test(title || ""), { title });

    // 2. settings round trip through chrome.storage
    const saved = await evalAsync(
      optionsTab,
      `await mprSaveSettings({ siteUrl: ${JSON.stringify(base)}, defaultYear: 2026,
         aiEnabled: true, aiBaseUrl: ${JSON.stringify(base + "/v1")}, aiApiKey: "test-key", aiModel: "mock-model" });
       return await mprGetSettings();`
    );
    check("settings save/read", saved.ok && saved.v && saved.v.siteUrl === base, saved);

    // 3. content-script extraction + background AI call.
    // The fixture is served over "localhost" while the configured site is
    // "127.0.0.1" — same server, different hostname — because the content
    // script only registers the extract listener on non-site pages.
    const fixtureBase = base.replace("//127.0.0.1", "//localhost");
    const fixtureTab = await newTab(fixtureBase + "/fixture");
    const extracted = await evalAsync(
      optionsTab,
      `const tabs = await chrome.tabs.query({});
       const t = tabs.find(x => (x.url || "").startsWith(${JSON.stringify(fixtureBase + "/fixture")}));
       if (!t) throw new Error("fixture tab not found");
       for (let i = 0; i < 50; i++) {
         try {
           const raw = await chrome.tabs.sendMessage(t.id, { type: "mpr-extract" });
           const ai = await mprSend({ type: "mpr-ai-extract", raw });
           return { raw, derived: mprDeriveHeuristics(raw), ai };
         } catch (e) {
           await new Promise((r) => setTimeout(r, 200)); // content script not injected yet
         }
       }
       throw new Error("content script never answered");`
    );
    check("extract: content script answers", extracted.ok, extracted);
    const ex = extracted.v || {};
    check("extract: json-ld product found", ex.raw?.jsonLd?.[0]?.name === "Traditional Mince Pies 6 pack", ex.raw?.jsonLd);
    check("extract: heuristic price is 425p", ex.derived?.priceInPence === 425, ex.derived);
    check("ai: background call to mock endpoint", ex.ai?.ok === true, ex.ai);
    check("ai: extracted values", ex.ai?.ok && /Mock Mart/.test(ex.ai.ai.display_name) && ex.ai.ai.pack_count === 6, ex.ai);

    // 4. happy-path import against the mock admin page
    const payload = {
      displayName: "Traditional Mince Pies 6 pack",
      brandName: "Mockbrand",
      brandSlug: "mockbrand",
      year: 2026,
      priceInPence: 425,
      packCount: 6,
      pieId: "traditional-mince-pies-6-pack",
      imageUrl: base + "/pie.jpg",
      webLink: base + "/fixture",
      fresh: false,
      validated: false,
      sourceUrl: base + "/fixture",
    };
    await evalAsync(optionsTab, `await chrome.storage.local.set({ mprPendingImport: ${JSON.stringify(payload)} }); return true;`);
    const importTab = await newTab(base + "/admin/makerpies?mprext=import");
    const banner = await pollBanner(importTab);
    check("import: success banner", /Added "Traditional Mince Pies 6 pack"/.test(banner || ""), { banner });

    const rec = await (await fetch(base + "/__received")).json();
    const brand = rec.brands[0] || {};
    check("import: brand auto-created", brand.id === "mockbrand" && brand.name === "Mockbrand", brand);
    const pie = rec.pieCreates[0] || {};
    const f = pie.fields || {};
    check(
      "import: pie form fields",
      f.year === "2026" && f.makerid === "mockbrand" && f.id === "traditional-mince-pies-6-pack" &&
        f.displayname === "Traditional Mince Pies 6 pack" && f.pack_count === "6" &&
        f.pack_price_in_pence === "425" && f.web_link === base + "/fixture" && !("fresh" in f) && !("validated" in f),
      f
    );
    check("import: image uploaded as png", pie.imgName === "traditional-mince-pies-6-pack.png" && pie.imgIsPng === true, pie);
    check("ai: endpoint called with bearer key", (rec.ai[0] || {}).auth === "Bearer test-key", (rec.ai[0] || {}).auth);

    // 5. failure path: image that 404s. No /__reset here on purpose: the
    // brand list still contains the brand created in step 4, so this import
    // exercises the "brand already exists" path (existing.id) as well.
    const pieCountBefore = (rec.pieCreates || []).length;
    await evalAsync(
      optionsTab,
      `await chrome.storage.local.set({ mprPendingImport: ${JSON.stringify({ ...payload, imageUrl: base + "/missing.jpg" })} }); return true;`
    );
    const badTab = await newTab(base + "/admin/makerpies?mprext=import");
    const badBanner = await pollBanner(badTab);
    check("import: failure banner on bad image", /import failed/.test(badBanner || "") && /image/.test(badBanner || ""), { badBanner });
    const rec2 = await (await fetch(base + "/__received")).json();
    check("import: nothing created on failure", (rec2.pieCreates || []).length === pieCountBefore, rec2.pieCreates);

    // 5b. brand-reuse path: import the same brand again with a valid image.
    // The brand list still holds "mockbrand" from step 4, so this must NOT
    // create a second brand and the pie must carry the existing id.
    // Regression test for existing.Id vs existing.id in mprEnsureBrand.
    await evalAsync(optionsTab, `await chrome.storage.local.set({ mprPendingImport: ${JSON.stringify(payload)} }); return true;`);
    const reuseTab = await newTab(base + "/admin/makerpies?mprext=import");
    const reuseBanner = await pollBanner(reuseTab);
    check("import: repeat import succeeds", /Added "/.test(reuseBanner || ""), { reuseBanner });
    const rec3 = await (await fetch(base + "/__received")).json();
    const reusePie = (rec3.pieCreates || []).at(-1) || {};
    check(
      "import: reuses existing brand (no duplicate, right makerid)",
      reusePie.fields?.makerid === "mockbrand" && rec3.brands.length === rec.brands.length,
      { makerid: reusePie.fields?.makerid, brands: rec3.brands.length }
    );

    // 5c. brand cache: the settings page's "Refresh from site" button opens
    // the site's brands admin page with ?mprext=refresh; the content script
    // there fetches the JSON same-origin and caches it, the options page
    // shows the count, and the next AI call carries the names in its prompt.
    await exec(optionsTab, `document.getElementById("siteUrl").value = ${JSON.stringify(base)}; return true;`);
    await evalAsync(optionsTab, `document.getElementById("refreshBrands").click(); return true;`);
    let cache = null;
    for (let i = 0; i < 50; i++) {
      cache = await evalAsync(optionsTab, "return await mprGetBrandCache();");
      if (cache.ok && cache.v.brands.length) break;
      await sleep(200);
    }
    const cachedBrands = (cache && cache.ok && cache.v.brands) || [];
    check(
      "brand cache: refresh button fills storage from the site",
      cache.ok && cache.v.error === "" &&
        cachedBrands.some((b) => b.id === "mockbrand") && cachedBrands.some((b) => b.id === "existingbrand"),
      cache
    );
    // the options page reacts to the storage change on its own
    let brandInfo = null;
    for (let i = 0; i < 50; i++) {
      brandInfo = await exec(optionsTab, 'return document.getElementById("brandInfo").textContent;');
      if (/brands loaded from local storage/.test(brandInfo || "")) break;
      await sleep(200);
    }
    check("options: brand count shown", /2 brands loaded from local storage/.test(brandInfo || ""), brandInfo);
    // the next AI extraction includes the cached brand names in its prompt
    await evalAsync(
      optionsTab,
      `return await mprSend({ type: "mpr-ai-extract", raw: { url: "http://prompt.test/", title: "t", jsonLd: [], meta: {}, priceCandidates: [], images: [], packHint: "", text: "" } });`
    );
    const rec4 = await (await fetch(base + "/__received")).json();
    const sysPrompt = ((((rec4.ai || []).slice(-1)[0] || {}).body || {}).messages || [{}])[0].content || "";
    check("ai: prompt lists cached brands", /"Mockbrand"/.test(sysPrompt) && /"Existing Brand"/.test(sysPrompt), sysPrompt.slice(0, 300));

    // 6. side panel UI: previews the product page, refined by the AI
    const panelTab = await newTab(extUrl("/sidepanel/sidepanel.html"));
    // Re-run the panel's load() after a delay; meanwhile make the fixture
    // tab the browser's active one — the panel queries {active,
    // currentWindow}. Firefox throttles timers in background tabs, and
    // exec'ing on another tab re-activates it, so give the timer a wide
    // margin and don't touch any tab until it has fired.
    await exec(panelTab, "setTimeout(() => load(), 3000); return true;");
    const sel = await chromeExec(
      `const t = gBrowser.tabs.find(t => t.linkedBrowser && t.linkedBrowser.currentURI &&
         t.linkedBrowser.currentURI.spec.startsWith(${JSON.stringify(fixtureBase + "/fixture")}));
       if (!t) return "fixture tab not found";
       gBrowser.selectedTab = t;
       return "selected";`
    );
    if (sel !== "selected") throw new Error("panel setup failed: " + JSON.stringify(sel));
    await sleep(3600); // let the delayed load() run against the fixture tab
    let ps = {};
    for (let i = 0; i < 75; i++) {
      const panelState = await exec(
        panelTab,
        'return JSON.stringify({ status: document.getElementById("status").textContent, name: document.getElementById("displayName").value, price: document.getElementById("price").value, pack: document.getElementById("packCount").value })'
      );
      ps = JSON.parse(panelState || "{}");
      // stop once the AI round trip has settled (merged name, or a failure status)
      if (/Mock Mart/.test(ps.name || "") || /refined with AI|refinement failed/.test(ps.status || "")) break;
      await sleep(200);
    }
    check(
      "panel: preview filled with AI-merged values",
      /Mock Mart Traditional Mince Pies/.test(ps.name || "") && ps.price === "4.25" && ps.pack === "6",
      ps
    );

    // 7. the toolbar button toggles the side panel (manifest `action` +
    // background.js onClicked -> sidebarAction.toggle). The panel content
    // lives in a cross-process <browser> element, so we assert the toggle
    // itself: panel container opens on click 1, closes on click 2.
    const findBtn = `() => {
      const win = Services.wm.getMostRecentWindow("navigator:browser");
      return win.document.querySelector("[id$='-BAP'][data-extensionid='" + ${JSON.stringify(EXT_ID)} + "']");
    }`;
    const btnInfo = await chromeExec(
      `const btn = (${findBtn})();
       if (!btn) return "not found";
       const r = btn.getBoundingClientRect();
       return JSON.stringify({ visible: r.width > 0 && !btn.hidden });`
    );
    const btn = btnInfo === "not found" ? null : JSON.parse(btnInfo);
    check("toolbar button present and visible", !!btn && btn.visible, btnInfo);
    if (btn) {
      await chromeExec(`(${findBtn})().click(); return true;`);
      await sleep(1500);
      const opened = await chromeExec(
        'const win = Services.wm.getMostRecentWindow("navigator:browser"); const cw = win.SidebarController.browser.contentWindow; return cw ? String(cw.location.href) : null;'
      );
      await chromeExec(`(${findBtn})().click(); return true;`);
      await sleep(1000);
      const closed = await chromeExec(
        'const win = Services.wm.getMostRecentWindow("navigator:browser"); const cw = win.SidebarController.browser.contentWindow; return cw ? String(cw.location.href) : null;'
      );
      check(
        "toolbar button toggles the side panel",
        /webext-panels\.xhtml/.test(opened || "") && /about:blank/.test(closed || ""),
        { opened, closed }
      );
    }
  } finally {
    await wd("DELETE", `/session/${sid}`).catch(() => {});
    try {
      process.kill(-gd.pid, "SIGKILL");
    } catch {}
    await mock.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? failed.length + " of " + results.length + " checks FAILED" : "all " + results.length + " checks passed");
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error("e2e crashed:", e);
  process.exit(1);
});
