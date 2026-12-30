// The addresses the agents' browser opens (docs/adr/agents-browser-opens-the-web-only.md): the
// web's, and for a design chat the files of its own folder. Chrome keeps a web page from sending
// its tab to a local file or to one of the browser's own pages; an address the agent gives comes
// from no page, so it is checked here.

import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";

/** What an agent wrote as an address: `localhost:3000` is http, `example.com` https; undefined when it reads as none. */
export function addressOf(given: string): URL | undefined {
  // `localhost:3000` and `example.com:8080` start as a scheme does, but a port follows.
  const named = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(given);
  const scheme = /^(localhost|127\.|\[::1\])/i.test(given) ? "http" : "https";
  const address = named ? given : `${scheme}://${given}`;
  return URL.canParse(address) ? new URL(address) : undefined;
}

/** Whether a chat's browser opens `url`: a web page, an empty one, or a file of `files`. */
export function opens(url: URL, files?: string): boolean {
  if (url.protocol === "http:" || url.protocol === "https:") return true;
  if (url.protocol === "about:") return url.pathname === "blank";
  return url.protocol === "file:" && files !== undefined && isIn(files, url);
}

/** Whether a tab may be left at `url`: what the chat opens, what a page of it made (`blob:`), or a failure. */
export function mayStay(url: string, files?: string): boolean {
  if (!URL.canParse(url)) return true;
  const at = new URL(url);
  return opens(at, files) || at.protocol === "blob:" || at.protocol === "chrome-error:";
}

/** Whether `url` names a file that is really in `folder`, links followed. */
function isIn(folder: string, url: URL): boolean {
  try {
    return realpathSync(fileURLToPath(url)).startsWith(realpathSync(folder) + sep);
  } catch {
    // No such file, or one on another machine.
    return false;
  }
}
