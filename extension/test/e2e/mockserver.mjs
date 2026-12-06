// Minimal stand-in for mincepierank.co.uk plus an OpenAI-compatible
// chat-completions endpoint, for the extension E2E test.
//
// Run standalone:  node mockserver.mjs [port]
// Or import:       startMockServer({port}) -> {base, received, close}
import http from "node:http";

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

export function startMockServer({ port = 0 } = {}) {
  const received = { brands: [], pieCreates: [], ai: [] };
  let pieSeq = 0;

  const fixturePage = (base) => `<!doctype html>
<html><head>
<meta charset="utf-8">
<title>Mock Mart | Traditional Mince Pies 6 pack</title>
<meta property="og:title" content="Mock Mart | Traditional Mince Pies 6 pack">
<meta property="og:image" content="${base}/og.jpg">
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Product","name":"Traditional Mince Pies 6 pack",
 "brand":{"@type":"Brand","name":"Mockbrand"},
 "image":"${base}/pie.jpg",
 "description":"Six traditional mince pies in a foil tray.",
 "offers":{"@type":"Offer","price":"4.25","priceCurrency":"GBP"}}
</script>
</head><body>
<h1>Traditional Mince Pies 6 pack</h1>
<div class="product-Price">£4.25</div>
<img src="${base}/pie.jpg" width="400" height="400" alt="pies">
<p>Traditional mince pies, 6 pack, made with real butter.</p>
</body></html>`;

  const adminPage = `<!doctype html>
<html><body><h1>Admin Pies</h1>
<form method="post" action="/admin/makerpies" enctype="multipart/form-data">
<input name="year" type="number"></form>
</body></html>`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://mock");
    const p = url.pathname;
    const base = "http://127.0.0.1:" + (server.address()?.port ?? port);

    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const readBody = () =>
      new Promise((resolve) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks)));
      });

    (async () => {
      if (req.method === "GET" && p === "/fixture") {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end(fixturePage(base));
      }
      if (req.method === "GET" && p === "/pie.jpg") {
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(PNG_1X1);
      }
      if (req.method === "GET" && p === "/missing.jpg") return res.writeHead(404).end();
      if (req.method === "GET" && p === "/__received") return json(200, received);

      // --- site endpoints the extension import uses
      if (req.method === "GET" && p === "/admin/brands") {
        if (req.headers.accepts !== "application/json") {
          res.writeHead(200, { "Content-Type": "text/html" });
          return res.end("<html><body>brands</body></html>");
        }
        // the real site lists every existing brand, including ones the
        // extension created earlier in the test run
        const list = [{ id: "existingbrand", name: "Existing Brand", website: "" }];
        for (const b of received.brands) list.push({ id: b.id, name: b.name, website: b.website || "" });
        return json(200, list);
      }
      if (req.method === "POST" && p === "/admin/brands/new") {
        const body = (await readBody()).toString("utf8");
        const fields = Object.fromEntries(new URLSearchParams(body));
        received.brands.push(fields);
        if (fields.id === "existingbrand") {
          res.writeHead(400, { "Content-Type": "text/html" });
          return res.end("already exists");
        }
        res.writeHead(303, { Location: "/admin/brands/" + fields.id });
        return res.end();
      }
      if (req.method === "GET" && p.startsWith("/admin/brands/")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html><body>brand page</body></html>");
      }
      if (req.method === "GET" && p === "/admin/makerpies") {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end(adminPage);
      }
      if (req.method === "POST" && p === "/admin/makerpies") {
        const body = await readBody();
        // Parse the multipart body part by part: split on the boundary
        // reported by the request's own Content-Type.
        const ct = req.headers["content-type"] || "";
        const bm = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/);
        const delimiter = bm ? "--" + (bm[1] || bm[2].trim()) : null;
        const fields = {};
        let imgName = null;
        let imgBytes = null;
        if (delimiter) {
          for (const part of body.toString("latin1").split(delimiter)) {
            const hdrEnd = part.indexOf("\r\n\r\n");
            if (hdrEnd < 0) continue; // preamble / epilogue
            const headers = part.slice(0, hdrEnd);
            let value = part.slice(hdrEnd + 4);
            if (value.endsWith("\r\n")) value = value.slice(0, -2); // CRLF before the next boundary
            const cd = headers.match(
              /Content-Disposition: form-data; name="([^"]+)"(?:;\s*filename="([^"]*)")?/
            );
            if (!cd) continue;
            if (cd[2]) {
              imgName = cd[2];
              imgBytes = Buffer.from(value, "latin1");
            } else {
              fields[cd[1]] = value;
            }
          }
        }
        received.pieCreates.push({ fields, imgName, imgIsPng: imgBytes && imgBytes.equals(PNG_1X1) });
        pieSeq++;
        res.writeHead(301, { Location: "/admin/makerpies/oid-" + pieSeq });
        return res.end();
      }
      if (req.method === "GET" && p.startsWith("/admin/makerpies/")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html><body>pie page</body></html>");
      }

      // --- OpenAI-compatible endpoint
      if (req.method === "POST" && p === "/v1/chat/completions") {
        const body = JSON.parse((await readBody()).toString("utf8"));
        received.ai.push({ auth: req.headers.authorization, body });
        const content = JSON.stringify({
          is_mince_pie: true,
          confidence: 0.9,
          display_name: "Mock Mart Traditional Mince Pies 6 x 100g",
          brand_name: "Mockbrand",
          pack_count: 6,
          price_in_pence: 425,
          image_url: base + "/pie.jpg",
          summary: "Six traditional mince pies.",
        });
        return json(200, { choices: [{ message: { content } }] });
      }

      res.writeHead(404).end();
    })().catch((e) => {
      res.writeHead(500).end(String(e));
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const base = "http://127.0.0.1:" + server.address().port;
      resolve({
        base,
        received,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// Standalone: keep it up until Ctrl-C.
if (process.argv[1] && process.argv[1].endsWith("mockserver.mjs")) {
  startMockServer({ port: Number(process.argv[2] || 18080) }).then(({ base }) => {
    console.log("mock server on " + base);
  });
}