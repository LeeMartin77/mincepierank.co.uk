# Mince Pie Rank Scraper (Firefox extension)

A Firefox (Manifest V3) extension for adding mince pies to
[mincepierank.co.uk](https://mincepierank.co.uk) from their product pages:

1. Open a potential mince pie's product page (Tesco, Waitrose, anyone).
2. Open **View → Sidebar → Mince Pie Rank** (press Alt first if the menu bar
   is hidden) — the preview opens in Firefox's sidebar.
3. If an AI endpoint is configured (see Settings), the raw page data is sent
   to it to produce a cleaner extraction; otherwise plain page heuristics
   (JSON-LD, OpenGraph/meta tags, price elements) are used.
4. Check/edit the preview, then press **Add to Mince Pie Rank**. The
   extension opens the site's admin page in a tab, which submits the pie for
   you (creating the brand first if it doesn't exist yet). A banner on that
   tab reports success or the exact problem.

You need to be signed in to the site as an admin for step 4 to work; the
extension submits through the site itself (a normal same-origin form
submission from a tab you're signed into), so no credentials are stored by
the extension.

## Installing (development)

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on…** and pick `extension/manifest.json`
   (or any file inside `extension/`).
3. Open **View → Sidebar → Mince Pie Rank** (press Alt first if the menu bar
   is hidden). Modern Firefox folds side-panel extensions into the sidebar —
   there is no toolbar button to pin, and the extension then also appears in
   the sidebar's tools menu. (On older Firefox versions the button is in the
   toolbar's Customize mode palette instead.)

Temporary add-ons are removed when Firefox restarts — reload it the same way
after each restart. For a lasting local install, sign the extension with
[`web-ext`](https://extensionworkshop.com/documentation/develop/getting-started-with-web-ext/)
or set `xpinstall.signatures.required=false` in `about:config` (dev/ESR
Firefox only).

## Settings (gear icon in the side panel)

- **AI extraction (optional)**: any OpenAI-compatible
  `/chat/completions` endpoint. Give the base URL (e.g.
  `https://api.openai.com/v1` or `http://localhost:11434/v1` for Ollama),
  an optional API key, and a model name. **Test AI endpoint** checks the
  wiring. The key is kept in the browser's local extension storage only.
- **Site URL**: where the extension submits pies (default
  `https://mincepierank.co.uk`; point it at your local dev server, e.g.
  `http://localhost:8080`, to test against that).
- **Default year**: pre-filled year for new pies.

## How it fits together

- `manifest.json` — MV3 manifest (Firefox: `sidebar_action` panel, event-page
  background, `<all_urls>` content script).
- `lib.js` — shared helpers (settings storage, slugs, price parsing,
  heuristic extraction shaping, AI merge). Pure functions are covered by
  `test/selftest.mjs` (`node extension/test/selftest.mjs`).
- `content/content.js` — on product pages: scrapes JSON-LD `Product`,
  OpenGraph/meta tags, price elements and images on request. On the site's
  `/admin/makerpies?mprext=import` page: runs the import — checks/creates
  the brand, downloads the image via the background page, fills the real
  admin form fields and POSTs them, then shows a result banner.
- `background.js` — AI endpoint calls and image downloads (the only place
  that talks to origins outside the site).
- `sidepanel/` — the preview UI.
- `options/` — settings page.

The site itself needs no changes: the import uses the existing admin
endpoints (`GET /admin/brands` with the `Accepts: application/json` header,
`POST /admin/brands/new`, `POST /admin/makerpies`) with your existing
session, which also keeps the site's cross-origin protection happy — a
direct POST from the extension would be (rightly) rejected.

## Known limits

- The site requires a pie image, so an image URL is mandatory in the
  preview; if the retailer's CDN refuses the download, paste a working URL.
- Brands are matched by slug or exact name; a brand the AI names slightly
  differently than the site's existing brand will be created as new. Check
  the brand field in the preview (a pie's brand can't be changed after
  creation).
- Extraction is best-effort per retailer page; the preview is always
  editable before anything is submitted.