// Render parity: does each setup's browser draw pages exactly as the user's own Chrome does?
// `node render.mjs [config…]` — opens visible Chrome windows for the headed configurations.
//
// The reference is the user's installed Google Chrome, headed, in a fresh profile, with nothing
// but a DevTools port to take the pictures (no automation flag, no emulation). Every
// configuration is pictured the same way (Page.captureScreenshot, the compositor's own output, on
// the full page up to 6000 CSS px), so what differs is the binary, its flags, the kind of context
// and what the driver emulates. A second reference session gives the noise floor of each page.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { chromium } from "playwright-core";
import { startRenderSite } from "./render-site.mjs";
import { CHROME, CHROME_FLAGS, sleep } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const shots = join(here, "results/render-shots");
const VIEW = { width: 1280, height: 720 };
const MAX_HEIGHT = 6000;
const PUBLIC = {
  wikipedia: "https://en.wikipedia.org/wiki/World_War_II",
  mdn: "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array",
  react: "https://react.dev/learn",
  github: "https://github.com/microsoft/playwright",
};

/** What the page sees of its browser: values a site can serve differently on. */
const DUMP = `(async () => {
  const mm = (q) => matchMedia(q).matches;
  let widevine = false;
  try { await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{ videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]); widevine = true; } catch {}
  const gl = document.createElement('canvas').getContext('webgl');
  const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const perm = async (name) => { try { return (await navigator.permissions.query({ name })).state; } catch (e) { return 'error'; } };
  const v = document.createElement('video');
  return {
    userAgent: navigator.userAgent,
    brands: (navigator.userAgentData?.brands ?? []).map((b) => b.brand).join(', '),
    webdriver: navigator.webdriver,
    languages: navigator.languages.join(','),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    plugins: navigator.plugins.length,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    windowChrome: typeof window.chrome === 'object' && !!window.chrome,
    devicePixelRatio,
    inner: innerWidth + 'x' + innerHeight,
    outer: outerWidth + 'x' + outerHeight,
    screen: screen.width + 'x' + screen.height + ' avail ' + screen.availWidth + 'x' + screen.availHeight + ' depth ' + screen.colorDepth,
    darkScheme: mm('(prefers-color-scheme: dark)'),
    reducedMotion: mm('(prefers-reduced-motion: reduce)'),
    pointerFine: mm('(pointer: fine)'),
    hover: mm('(hover: hover)'),
    displayModeBrowser: mm('(display-mode: browser)'),
    scrollbarWidth: innerWidth - document.documentElement.clientWidth,
    webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl ? gl.getParameter(gl.RENDERER) : 'none'),
    h264: v.canPlayType('video/mp4; codecs="avc1.42E01E"') || 'no',
    aac: v.canPlayType('audio/mp4; codecs="mp4a.40.2"') || 'no',
    hevc: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || 'no',
    widevine,
    notifications: typeof Notification === 'undefined' ? 'none' : Notification.permission,
    permGeolocation: await perm('geolocation'),
    permNotifications: await perm('notifications'),
    systemFont: document.fonts.check('12px -apple-system') + '/' + document.fonts.check('12px "Helvetica Neue"'),
  };
})()`;

// ---- A tiny CDP client over the browser's websocket (Node has WebSocket built in).
async function cdpConnect(ws) {
  const socket = new WebSocket(ws);
  await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
  let id = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const reply = pending.get(message.id);
    if (!reply) return;
    pending.delete(message.id);
    message.error ? reply.reject(new Error(`${reply.method}: ${message.error.message}`)) : reply.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject, method });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { send, close: () => socket.close() };
}

function launchChrome(args) {
  const profile = mkdtempSync(join(tmpdir(), "render-chrome-"));
  const child = spawn(CHROME, [...args, `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const ws = new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (l) => l.startsWith("DevTools listening on ") && resolve(l.slice(22).trim()));
    lines.on("close", () => reject(new Error("Chrome exited before its DevTools socket")));
  });
  return {
    ws,
    async stop() {
      child.kill("SIGTERM");
      await sleep(800);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** A page of a raw-CDP browser: the existing tab (default context) or a new context's tab. */
async function rawPage(cdp, { newContext }) {
  let targetId;
  if (newContext) {
    const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: false });
    ({ targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId }));
  } else {
    const { targetInfos } = await cdp.send("Target.getTargets");
    ({ targetId } = targetInfos.find((t) => t.type === "page"));
  }
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  return { send: (m, p) => cdp.send(m, p, sessionId), browser: cdp.send, targetId };
}

/** Sizes a headed window so the page's viewport is exactly VIEW, without any emulation. */
async function fitWindow(page) {
  const { windowId } = await page.browser("Browser.getWindowForTarget", { targetId: page.targetId });
  for (let i = 0; i < 3; i++) {
    const { result } = await page.send("Runtime.evaluate", { expression: "[outerWidth - innerWidth, outerHeight - innerHeight]", returnByValue: true });
    const [dw, dh] = result.value;
    await page.browser("Browser.setWindowBounds", { windowId, bounds: { left: 40, top: 40, width: VIEW.width + dw, height: VIEW.height + dh, windowState: "normal" } });
    await sleep(400);
  }
}

async function evaluate(page, expression) {
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  return result.value;
}

async function capture(page, url, file) {
  await page.navigate(url);
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    const ready = await evaluate(page, "document.readyState === 'complete' && (!document.querySelector('[data-ready]') ? !/render\\/(fonts|video)/.test(location.pathname) : true)").catch(() => false);
    if (ready) break;
    await sleep(200);
  }
  await sleep(2500);
  const metrics = await page.send("Page.getLayoutMetrics");
  const width = VIEW.width;
  const height = Math.min(Math.ceil(metrics.cssContentSize.height), MAX_HEIGHT);
  const { data } = await page.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, "base64"));
  return evaluate(page, DUMP);
}

// ---- The configurations. Each returns { page, stop } where page has send/navigate.
const rawNavigate = (page) => async (url) => {
  await page.send("Page.navigate", { url });
};

const CONFIGS = {
  // The user's Chrome, headed, opened normally: the reference.
  REF: async () => {
    const chrome = launchChrome(["--no-first-run", "--no-default-browser-check"]);
    const cdp = await cdpConnect(await chrome.ws);
    const page = await rawPage(cdp, { newContext: false });
    await fitWindow(page);
    return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
  },
  // Option C exactly as the prototype runs: its flags, headless, a new context, 1280x720 at DPR 1.
  C: async () => {
    const chrome = launchChrome(CHROME_FLAGS.filter((f) => !f.startsWith("--remote-debugging-port")));
    const cdp = await cdpConnect(await chrome.ws);
    const page = await rawPage(cdp, { newContext: true });
    await page.send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: 1, mobile: false });
    return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
  },
  // Option C headed: the same flags without --headless, the window sized like the reference's.
  "C-headed": async () => {
    const chrome = launchChrome(CHROME_FLAGS.filter((f) => f !== "--headless" && !f.startsWith("--remote-debugging-port")));
    const cdp = await cdpConnect(await chrome.ws);
    const page = await rawPage(cdp, { newContext: true });
    await fitWindow(page);
    return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
  },
  // Option C headless with what parity needs: the display's DPR, the system's color scheme, and
  // the headed user agent (no "HeadlessChrome").
  "C-parity": async (ref) => {
    const chrome = launchChrome(CHROME_FLAGS.filter((f) => !f.startsWith("--remote-debugging-port")));
    const cdp = await cdpConnect(await chrome.ws);
    const page = await rawPage(cdp, { newContext: true });
    await page.send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: ref.devicePixelRatio, mobile: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: ref.darkScheme ? "dark" : "light" }] });
    await page.send("Emulation.setUserAgentOverride", { userAgent: ref.userAgent });
    return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
  },
};

// Option C headless, with launch flags instead of emulation where one exists: the display's
// scale and color profile, the window size, Widevine allowed to install; the system's color
// scheme and the headed user agent (brands kept) by emulation.
CONFIGS["C-parity2"] = async (ref) => {
  const flags = CHROME_FLAGS.filter((f) => !f.startsWith("--remote-debugging-port") && f !== "--disable-component-update" && f !== "--disable-background-networking");
  const chrome = launchChrome([...flags, `--force-device-scale-factor=${ref.devicePixelRatio}`, "--force-color-profile=display-p3-d65", "--window-size=1280,720"]);
  const cdp = await cdpConnect(await chrome.ws);
  const page = await rawPage(cdp, { newContext: true });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: ref.darkScheme ? "dark" : "light" }] });
  const version = ref.userAgent.match(/Chrome\/([\d.]+)/)[1];
  await page.send("Emulation.setUserAgentOverride", {
    userAgent: ref.userAgent,
    userAgentMetadata: {
      brands: ref.brands.split(", ").map((brand) => ({ brand, version: brand === "Not.A/Brand" ? "99" : version.split(".")[0] })),
      fullVersion: version, platform: "macOS", platformVersion: "", architecture: "arm", model: "", mobile: false,
    },
  });
  return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
};
// Option C headed, Widevine allowed to install (no --disable-component-update).
CONFIGS["C-headed-widevine"] = async () => {
  const flags = CHROME_FLAGS.filter((f) => f !== "--headless" && !f.startsWith("--remote-debugging-port") && f !== "--disable-component-update" && f !== "--disable-background-networking");
  const chrome = launchChrome(flags);
  const cdp = await cdpConnect(await chrome.ws);
  const page = await rawPage(cdp, { newContext: true });
  await fitWindow(page);
  return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
};

// The launch configurations this study ends on, for each option, headed and headless: parity
// flags only, nothing emulated but the color scheme where a headless browser has no system's.
const PARITY_DROPPED = ["--disable-component-update", "--disable-background-networking"];
const parityFlags = (ref, headless) => [
  "--disable-blink-features=AutomationControlled",
  ...(headless
    ? [`--screen-info={${ref.screen.split(" ")[0]} devicePixelRatio=${ref.devicePixelRatio} colorDepth=${ref.screen.split(" ").at(-1)}}`,
       `--window-size=${ref.outer.replace("x", ",")}`, "--force-color-profile=display-p3-d65"]
    : []),
];
for (const headless of [false, true]) {
  const suffix = headless ? "headless-final" : "headed-final";
  CONFIGS[`C-${suffix}`] = async (ref) => {
    const flags = CHROME_FLAGS.filter((f) => (headless || f !== "--headless") && !f.startsWith("--remote-debugging-port") && !PARITY_DROPPED.includes(f));
    const chrome = launchChrome([...flags, ...parityFlags(ref, headless)]);
    const cdp = await cdpConnect(await chrome.ws);
    const page = await rawPage(cdp, { newContext: true });
    if (headless) await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: ref.darkScheme ? "dark" : "light" }] });
    else await fitWindow(page);
    return { page: { ...page, navigate: rawNavigate(page) }, stop: async () => (cdp.close(), await chrome.stop()) };
  };
}

async function playwrightConfig(launch, contextOptions, { headed } = {}) {
  const browser = await chromium.launch(launch);
  const context = await browser.newContext(contextOptions);
  const pwPage = await context.newPage();
  const session = await context.newCDPSession(pwPage);
  const browserSession = await browser.newBrowserCDPSession();
  const { targetInfo } = await session.send("Target.getTargetInfo");
  const page = {
    send: (m, p) => session.send(m, p),
    browser: (m, p) => browserSession.send(m, p),
    targetId: targetInfo.targetId,
    navigate: (url) => pwPage.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {}),
  };
  if (headed) await fitWindow(page);
  return { page, stop: () => browser.close() };
}

// Option D: Playwright driving the user's Chrome, as setup D runs it, headless and headed.
CONFIGS.D = () => playwrightConfig({ executablePath: CHROME, headless: true }, { viewport: VIEW });
CONFIGS["D-headed"] = () => playwrightConfig({ executablePath: CHROME, headless: false }, { viewport: null }, { headed: true });
CONFIGS["D-parity"] = (ref) =>
  playwrightConfig(
    { executablePath: CHROME, headless: true },
    { viewport: VIEW, deviceScaleFactor: ref.devicePixelRatio, colorScheme: ref.darkScheme ? "dark" : "light", userAgent: ref.userAgent, locale: ref.locale, timezoneId: ref.timeZone },
  );
// Option D headed without the Playwright defaults that change pixels: no forced sRGB profile, no
// color scheme emulation, Widevine allowed to install.
const PLAYWRIGHT_RENDER_DEFAULTS = ["--force-color-profile=srgb", "--disable-component-update", "--disable-background-networking", "--enable-automation"];
CONFIGS["D-headed-fixed"] = () =>
  playwrightConfig({ executablePath: CHROME, headless: false, ignoreDefaultArgs: PLAYWRIGHT_RENDER_DEFAULTS }, { viewport: null, colorScheme: null }, { headed: true });
CONFIGS["D-parity2"] = (ref) =>
  playwrightConfig(
    {
      executablePath: CHROME, headless: true, ignoreDefaultArgs: PLAYWRIGHT_RENDER_DEFAULTS,
      args: [`--force-device-scale-factor=${ref.devicePixelRatio}`, "--force-color-profile=display-p3-d65", "--window-size=1280,720"],
    },
    { viewport: null, colorScheme: ref.darkScheme ? "dark" : "light" },
  );

CONFIGS["D-headed-final"] = (ref) =>
  playwrightConfig({ executablePath: CHROME, headless: false, ignoreDefaultArgs: PLAYWRIGHT_RENDER_DEFAULTS, args: parityFlags(ref, false) }, { viewport: null, colorScheme: null }, { headed: true });
CONFIGS["D-headless-final"] = (ref) =>
  playwrightConfig(
    { executablePath: CHROME, headless: true, ignoreDefaultArgs: PLAYWRIGHT_RENDER_DEFAULTS, args: parityFlags(ref, true) },
    { viewport: null, colorScheme: ref.darkScheme ? "dark" : "light" },
  );

// Playwright's own builds instead of the user's Chrome: the headless shell it uses when headless,
// and Chrome for Testing when headed. The machine's cached revision is used (PLAYWRIGHT_BUILDS).
const BUILDS = process.env.PLAYWRIGHT_BUILDS ?? join(process.env.HOME, "Library/Caches/ms-playwright");
const HEADLESS_SHELL = join(BUILDS, "chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell");
const CHROME_FOR_TESTING = join(BUILDS, "chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
CONFIGS["D-bundled"] = () => playwrightConfig({ executablePath: HEADLESS_SHELL, headless: true }, { viewport: VIEW });
CONFIGS["D-bundled-headed"] = () => playwrightConfig({ executablePath: CHROME_FOR_TESTING, headless: false }, { viewport: null }, { headed: true });

function diff(a, b) {
  const one = PNG.sync.read(readFileSync(a));
  const two = PNG.sync.read(readFileSync(b));
  if (one.width !== two.width || one.height !== two.height) return { size: `${two.width}x${two.height} vs ${one.width}x${one.height}` };
  const total = one.width * one.height;
  const exact = pixelmatch(one.data, two.data, null, one.width, one.height, { threshold: 0, includeAA: true });
  const perceptual = pixelmatch(one.data, two.data, null, one.width, one.height, { threshold: 0.1, includeAA: false });
  return { exactPct: +((100 * exact) / total).toFixed(3), perceptualPct: +((100 * perceptual) / total).toFixed(3) };
}

let plainDump;
const { server, origin } = await startRenderSite({ dump: DUMP, onDump: (d) => (plainDump = d) });

/** The user's Chrome opened as a person opens it: no DevTools port, no flag but a fresh profile. */
async function plainChromeDump() {
  const profile = mkdtempSync(join(tmpdir(), "render-chrome-"));
  const child = spawn(CHROME, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,807", `${origin}/render/dump`], { stdio: "ignore" });
  const started = Date.now();
  while (!plainDump && Date.now() - started < 30_000) await sleep(200);
  child.kill("SIGTERM");
  await sleep(800);
  rmSync(profile, { recursive: true, force: true });
  return plainDump ?? { error: "no dump within 30 s" };
}
const pages = {
  css: `${origin}/render/css`,
  fonts: `${origin}/render/fonts`,
  canvas: `${origin}/render/canvas`,
  dark: `${origin}/render/dark`,
  video: `${origin}/render/video`,
  spa: `${origin}/render/spa`,
  ...PUBLIC,
};
const wanted = process.argv.slice(2);
const order = ["REF", "REF2", ...Object.keys(CONFIGS).filter((c) => c !== "REF")].filter((c) => !wanted.length || ["REF", "REF2"].includes(c) || wanted.includes(c));
// A run of some configurations adds to the previous results instead of replacing them.
const previous = join(here, "results/render.json");
const results = wanted.length && existsSync(previous) ? JSON.parse(readFileSync(previous, "utf8")) : { pages: Object.keys(pages), dumps: {}, diffs: {} };
try {
  results.dumps.PLAIN = await plainChromeDump();
  let ref;
  for (const name of order) {
    const config = CONFIGS[name === "REF2" ? "REF" : name];
    console.error(`config ${name}`);
    mkdirSync(join(shots, name), { recursive: true });
    let started;
    try {
      started = await config(ref);
    } catch (error) {
      results.diffs[name] = { error: `could not start: ${error.message.split("\n")[0]}` };
      continue;
    }
    const { page, stop } = started;
    try {
      for (const [key, url] of Object.entries(pages)) {
        const dump = await capture(page, url, join(shots, name, `${key}.png`)).catch((e) => ({ error: e.message }));
        if (key === "css") results.dumps[name] = dump;
        if (name === "REF" && key === "css") ref = dump;
      }
    } finally {
      await stop();
    }
    if (name !== "REF") {
      results.diffs[name] = {};
      writeFileSync(join(here, "results/render.json"), JSON.stringify(results, null, 2));
      for (const key of Object.keys(pages)) {
        try {
          results.diffs[name][key] = diff(join(shots, "REF", `${key}.png`), join(shots, name, `${key}.png`));
        } catch (e) {
          results.diffs[name][key] = { error: e.message.slice(0, 120) };
        }
      }
    }
  }
} finally {
  server.close();
}
writeFileSync(join(here, "results/render.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.diffs, null, 1));
process.exit(0);
