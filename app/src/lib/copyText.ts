import { isMac } from "./keys";
import { isTauri } from "./native";

// WKWebView can leave a clipboard write pending indefinitely.
async function bounded(write: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Clipboard write timed out")), 2000);
  });
  try {
    await Promise.race([write, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function copyText(plain: string, html?: string): Promise<void> {
  if (isMac && isTauri) {
    try {
      await bounded(import("@tauri-apps/api/core").then(({ invoke }) => invoke<void>("copy_text", { plain, html })));
      return;
    } catch {
      // The webview can still copy if the native command is unavailable.
    }
  }
  if (html !== undefined && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await bounded(navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([plain], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]));
      return;
    } catch {
      // Some webviews expose rich copying but only allow plain text.
    }
  }
  await bounded(navigator.clipboard.writeText(plain));
}
