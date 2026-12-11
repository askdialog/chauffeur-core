// The local test site every scenario logs into: a login form that sets an HttpOnly session
// cookie, an app page that writes localStorage, and a heavy SPA-like page (big DOM, images,
// a running animation) that renders the same on every run.
import { createServer } from "node:http";

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map((c) => c.split("=")),
  );
}

export function heavy(seed) {
  const rows = Array.from({ length: 3000 }, (_, i) => {
    const n = (i * 7919 + seed) % 10007;
    return `<tr><td>Row ${i}</td><td>${n}</td><td><a href="#r${i}">Item ${n}</a></td><td><input aria-label="Qty ${i}" value="${n % 9}"></td></tr>`;
  }).join("");
  const images = Array.from({ length: 150 }, (_, i) => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300'><rect width='400' height='300' fill='hsl(${(i * 37 + seed) % 360},70%,60%)'/><text x='20' y='150' font-size='40'>${i}</text></svg>`;
    return `<img alt="Card ${i}" width="200" height="150" src="data:image/svg+xml,${encodeURIComponent(svg)}">`;
  }).join("");
  return page(
    `Heavy ${seed}`,
    `<nav><a href="/app">Home</a> <a href="/heavy?seed=${seed + 1}">Next</a></nav>
     <main><h1>Catalogue ${seed}</h1>
     <button id="more" onclick="more()">Load more</button>
     <canvas id="c" width="600" height="200"></canvas>
     <div id="cards">${images}</div>
     <table><tbody id="rows">${rows}</tbody></table></main>
     <script>
       window.blob = Array.from({ length: 200000 }, (_, i) => ({ i, s: 'v' + i }));
       function more() {
         const t = document.getElementById('rows');
         for (let i = 0; i < 1000; i++) { const r = t.insertRow(); r.insertCell().textContent = 'More ' + i; }
       }
       const ctx = document.getElementById('c').getContext('2d'); let f = 0;
       (function draw() { ctx.fillStyle = 'hsl(' + (f++ % 360) + ',80%,50%)'; ctx.fillRect(f % 600, 0, 4, 200); requestAnimationFrame(draw); })();
     </script>`,
  );
}

export function startSite() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const user = cookies(req).session;
    const html = (body) => res.writeHead(200, { "content-type": "text/html" }).end(body);
    if (url.pathname === "/login" && req.method === "POST") {
      let data = "";
      req.on("data", (d) => (data += d));
      req.on("end", () => {
        const name = new URLSearchParams(data).get("user") || "nobody";
        res
          .writeHead(303, { location: "/app", "set-cookie": `session=${name}; HttpOnly; Path=/` })
          .end();
      });
      return;
    }
    if (url.pathname === "/login")
      return html(
        page(
          "Login",
          `<form method="post" action="/login"><label>User <input name="user"></label><button type="submit">Sign in</button></form>`,
        ),
      );
    if (url.pathname === "/app")
      return html(
        page(
          "App",
          `<h1>Signed in as ${user ?? "anonymous"}</h1><script>localStorage.setItem('agent', ${JSON.stringify(user ?? "")});</script><a href="/heavy?seed=1">Catalogue</a>`,
        ),
      );
    if (url.pathname === "/chatty")
      return html(
        page(
          "Chatty",
          `<h1>Dev server</h1><script>
             const pad = 'x'.repeat(1000);
             setInterval(() => { for (let i = 0; i < 20; i++) console.log('[hmr] tick', Date.now(), pad); }, 100);
             setInterval(() => fetch('/whoami?poll=' + Date.now()), 100);
           </script>`,
        ),
      );
    if (url.pathname === "/whoami") return res.end(user ?? "anonymous");
    if (url.pathname === "/heavy") return html(heavy(Number(url.searchParams.get("seed") ?? 1)));
    res.writeHead(404).end();
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })),
  );
}
