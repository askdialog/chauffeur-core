/** Chauffeur's mark, as app/src-tauri/icons/source.svg draws it: the image holds only src/. */
const MARK = `<svg viewBox="100 100 824 824"><defs><linearGradient id="ground" x1="236" y1="236" x2="788" y2="788" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F6D7FC"/><stop offset=".55" stop-color="#F5BBBD"/><stop offset="1" stop-color="#F3B37D"/></linearGradient></defs><rect x="100" y="100" width="824" height="824" rx="184" fill="url(#ground)"/><path d="M702.7 351.9 A249 249 0 1 0 702.7 672.1" fill="none" stroke="#141414" stroke-width="96"/><circle cx="762" cy="512" r="51" fill="#141414"/></svg>`;
const SIGNS = {
  done: `<svg class="sign" style="background:#4cc38a" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  failed: `<svg class="sign" style="background:#f0b545" viewBox="0 0 24 24"><path d="M12 6.5v7M12 17.5v.01"/></svg>`,
};
/** What the pages need of a content security policy: their style is inline, and they load nothing. */
export const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

type Page = { title: string; text: string; sign?: keyof typeof SIGNS; action?: { href: string; label: string }; note?: string; /** Where the browser goes on to by itself. */ next?: string };

/** A page the browser shows on the way to Chauffeur, with the look of the one its own sign-in ends on. */
export function page({ title, text, sign, action, note, next }: Page): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${next ? `<meta http-equiv="refresh" content="0;url=${next}">` : ""}<title>${title} · Chauffeur</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f0f11;color:#e4e4e7;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:26rem;padding:24px 24px 12vh;text-align:center}
.mark{position:relative;width:72px;height:72px;margin:0 auto 24px}
.mark>svg:first-child{width:72px;height:72px}
.sign{position:absolute;right:-6px;bottom:-6px;width:16px;height:16px;padding:5px;border-radius:50%;border:3px solid #0f0f11;fill:none;stroke:#0f0f11;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
h1{margin:0 0 6px;font-size:22px;font-weight:600;line-height:1.3;letter-spacing:-.3px}
p{margin:0;color:#a0a0a8}
a{display:inline-block;margin:20px 0;padding:9px 18px;border-radius:8px;background:#5a61db;color:#fff;font-weight:500;text-decoration:none}
a:hover{background:#6068e6}
a:focus-visible{outline:2px solid #8d94f7;outline-offset:3px}
.note{font-size:13px;color:#91919b}
</style></head>
<body><main><div class="mark" aria-hidden="true">${MARK}${sign ? SIGNS[sign] : ""}</div><h1>${title}</h1><p>${text}</p>${action ? `<a href="${action.href}">${action.label}</a>` : ""}${note ? `<p class="note">${note}</p>` : ""}</main></body></html>`;
}
