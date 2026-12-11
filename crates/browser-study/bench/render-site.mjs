// Deterministic pages for the render parity check: each draws the same pixels on every load, so
// any difference between two browsers comes from the browser, its flags or its emulation.
import { createServer } from "node:http";
import { heavy } from "./site.mjs";

const page = (title, head, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const PAGES = {
  // Gradients, shadows, transforms, filters, blend modes; animations stopped at a fixed time.
  css: page(
    "CSS",
    `<style>
      body { margin: 0; font: 16px -apple-system, Helvetica, sans-serif; background: #f4f1ea; }
      .grid { display: grid; grid-template-columns: repeat(4, 280px); gap: 24px; padding: 24px; }
      .card { height: 180px; border-radius: 18px; box-shadow: 0 12px 30px rgba(0,0,0,.25), inset 0 1px 0 #fff8; }
      .a { background: linear-gradient(135deg, #ff6b6b, #5f27cd); }
      .b { background: radial-gradient(circle at 30% 30%, #feca57, #ff9ff3 60%, #48dbfb); }
      .c { background: conic-gradient(from 45deg, #1dd1a1, #54a0ff, #ee5253, #1dd1a1); transform: rotate(-6deg) skewX(4deg); }
      .d { background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Ccircle cx='20' cy='20' r='12' fill='%23222'/%3E%3C/svg%3E"), #ddd; filter: blur(1.5px) saturate(1.8); }
      .e { background: #0abde3; mix-blend-mode: multiply; outline: 6px dashed #222; outline-offset: -14px; }
      .f { background: repeating-linear-gradient(45deg, #222 0 6px, #eee 6px 14px); clip-path: polygon(10% 0, 100% 20%, 85% 100%, 0 80%); }
      .g { background: #fff; border: 1px solid #ccc; display: grid; place-items: center; font-size: 28px; text-shadow: 2px 2px 0 #f0f, -2px -2px 0 #0ff; }
      .h { background: linear-gradient(#fff0, #000a), linear-gradient(90deg, red, orange, yellow, green, blue, violet); backdrop-filter: blur(4px); }
      .spin { width: 120px; height: 120px; margin: 24px; background: #222; animation: spin 3s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      p { max-width: 900px; padding: 0 24px; line-height: 1.5; }
    </style>`,
    `<div class="grid">${"abcdefgh".split("").map((c) => `<div class="card ${c}">${c === "g" ? "Shadowed text" : ""}</div>`).join("")}</div>
     <div class="spin"></div>
     <p>${"The quick brown fox jumps over the lazy dog. ".repeat(12)}</p>
     <script>document.getAnimations().forEach((a) => { a.pause(); a.currentTime = 750; });</script>`,
  ),
  // Web fonts from Google Fonts, system fonts, emoji, subpixel text at several sizes.
  fonts: page(
    "Fonts",
    `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
     <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&family=Roboto+Mono&family=Playfair+Display:ital@1&display=block" rel="stylesheet">
     <style>body { margin: 24px; background: #fff; color: #111; } h1 { font: 700 44px Inter; } .mono { font: 18px 'Roboto Mono'; }
       .serif { font: italic 34px 'Playfair Display'; } .sys { font: 15px -apple-system, system-ui; } .tiny { font: 9px Inter; } .emoji { font-size: 40px; }</style>`,
    `<h1>Inter 700: Hamburgefonstiv 0123456789</h1>
     <p class="serif">Playfair italic: The art of typography</p>
     <p class="mono">Roboto Mono: fn main() { println!("{}", 42); }</p>
     <p class="sys">${"System UI text renders with the platform's font smoothing. ".repeat(6)}</p>
     <p class="tiny">${"Nine pixel Inter for hinting and antialiasing. ".repeat(10)}</p>
     <p class="emoji">😀🚗🇫🇷👩🏽‍💻🧪</p>
     <script>document.fonts.ready.then(() => document.body.setAttribute('data-ready', '1'));</script>`,
  ),
  // A fixed 2D drawing and a WebGL triangle with a gradient.
  canvas: page(
    "Canvas",
    `<style>body { margin: 24px; background: #fff; } canvas { border: 1px solid #ccc; margin-right: 16px; }</style>`,
    `<canvas id="c2" width="400" height="300"></canvas><canvas id="gl" width="400" height="300"></canvas><pre id="info"></pre>
     <script>
       const c = document.getElementById('c2').getContext('2d');
       const g = c.createLinearGradient(0, 0, 400, 300); g.addColorStop(0, '#ff6b6b'); g.addColorStop(1, '#5f27cd');
       c.fillStyle = g; c.fillRect(0, 0, 400, 300);
       c.strokeStyle = '#fff'; c.lineWidth = 3; for (let i = 0; i < 12; i++) { c.beginPath(); c.arc(200, 150, 10 + i * 11, 0, Math.PI * (0.5 + i / 8)); c.stroke(); }
       c.font = '28px sans-serif'; c.fillStyle = '#fff'; c.fillText('Canvas 2D text', 90, 280);
       const gl = document.getElementById('gl').getContext('webgl', { preserveDrawingBuffer: true });
       const info = document.getElementById('info');
       if (!gl) { info.textContent = 'WebGL unavailable'; } else {
         const vs = 'attribute vec2 p; attribute vec3 col; varying vec3 v; void main() { v = col; gl_Position = vec4(p, 0, 1); }';
         const fs = 'precision mediump float; varying vec3 v; void main() { gl_FragColor = vec4(v, 1); }';
         const sh = (t, s) => { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); return x; };
         const prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog); gl.useProgram(prog);
         const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
         gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, .8, 1, 0, 0, -.8, -.7, 0, 1, 0, .8, -.7, 0, 0, 1]), gl.STATIC_DRAW);
         const p = gl.getAttribLocation(prog, 'p'), col = gl.getAttribLocation(prog, 'col');
         gl.enableVertexAttribArray(p); gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 20, 0);
         gl.enableVertexAttribArray(col); gl.vertexAttribPointer(col, 3, gl.FLOAT, false, 20, 8);
         gl.clearColor(.1, .1, .1, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 3);
         const dbg = gl.getExtension('WEBGL_debug_renderer_info');
         info.textContent = 'WebGL renderer: ' + (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
       }
     </script>`,
  ),
  // Styles that follow the user's light or dark appearance.
  dark: page(
    "Dark mode",
    `<meta name="color-scheme" content="light dark"><style>
       :root { color-scheme: light dark; } body { margin: 0; padding: 32px; font: 18px -apple-system, sans-serif; }
       .panel { padding: 24px; border-radius: 12px; background: #eef; color: #113; }
       @media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } .panel { background: #223; color: #ccf; } }
       input, button, select { font-size: 16px; margin: 8px; }
     </style>`,
    `<h1>Appearance follows the system</h1><div class="panel">This panel is light in light mode and dark in dark mode.</div>
     <p><input value="Native input"> <button>Native button</button> <select><option>Native select</option></select> <input type="checkbox" checked> <input type="range"></p>
     <p id="scheme"></p><script>document.getElementById('scheme').textContent = 'prefers-color-scheme: ' + (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');</script>`,
  ),
  // H.264/AAC video stopped on a frame, and what the browser says it can play.
  video: page(
    "Video",
    `<style>body { margin: 24px; font: 15px monospace; } video { width: 640px; }</style>`,
    `<video id="v" muted playsinline preload="auto" src="https://www.w3schools.com/html/mov_bbb.mp4"></video><pre id="codecs"></pre>
     <script>
       const v = document.getElementById('v');
       v.addEventListener('loadeddata', () => { v.currentTime = 1; });
       v.addEventListener('seeked', () => document.body.setAttribute('data-ready', '1'));
       v.addEventListener('error', () => document.body.setAttribute('data-ready', 'error'));
       const types = { 'H.264': 'video/mp4; codecs="avc1.42E01E"', AAC: 'audio/mp4; codecs="mp4a.40.2"', VP9: 'video/webm; codecs="vp9"', AV1: 'video/mp4; codecs="av01.0.05M.08"', HEVC: 'video/mp4; codecs="hvc1.1.6.L93.B0"' };
       const lines = Object.entries(types).map(([k, t]) => k + ': ' + (v.canPlayType(t) || 'no'));
       navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{ videoCapabilities: [{ contentType: types['H.264'] }] }])
         .then(() => 'Widevine: yes', () => 'Widevine: no')
         .then((w) => { document.getElementById('codecs').textContent = lines.concat(w).join('\\n'); });
     </script>`,
  ),
};

/**
 * `dump` is a script whose promise gives what the page sees; /render/dump runs it and posts the
 * result back to `onDump`, so a browser with no DevTools port at all can report it.
 */
export function startRenderSite({ dump, onDump } = {}) {
  const server = createServer((req, res) => {
    const name = new URL(req.url, "http://localhost").pathname.replace(/^\/render\//, "");
    if (name === "dump" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => (onDump?.(JSON.parse(body)), res.end("ok")));
      return;
    }
    if (name === "dump")
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end(`<!doctype html><body>dump<script>${dump}.then((d) => fetch('/render/dump', { method: 'POST', body: JSON.stringify(d) }));</script>`);
    // The bench's heavy SPA-like page, its canvas animation stopped so that it draws one frame.
    if (name === "spa") return res.writeHead(200, { "content-type": "text/html" }).end(heavy(1).replace("requestAnimationFrame(draw);", ""));
    if (!PAGES[name]) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" }).end(PAGES[name]);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })),
  );
}
