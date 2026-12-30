// The window of Connect phone, a page of the phone's host: tested here, where there is a DOM.
import { expect } from "bun:test";
import { domTest } from "@/test/dom";
import { pairingHtml, pairingScript } from "../../../relay/src/pairing-page";

const file = import.meta.path;
/** What the host gave the page it opened. */
const PAGE = "p".repeat(43);
const element = (id: string) => document.getElementById(id) as HTMLInputElement;

/** The page on a host whose state the test changes; `tick` is the page's own second. */
async function open({ copies = true } = {}) {
  const host = { hasCode: true, generation: 1, expiresAt: Date.now() + 60_000, status: "", devices: [] };
  const answers = new Map<string, () => Promise<Response>>();
  const asked: { path: string; shown: string | null }[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    asked.push({ path, shown: new Headers(init?.headers).get("x-chauffeur-page") });
    if (path === "/status") return answers.get(path)?.() ?? Response.json(host);
    return answers.get(path)?.() ?? new Response(`code ${host.generation}`);
  }) as typeof fetch;
  let refresh = () => {};
  globalThis.setInterval = ((run: () => void) => { refresh = run; return 0; }) as unknown as typeof setInterval;
  const copied: string[] = [];
  document.execCommand = () => {
    const field = element("code");
    copied.push(field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0));
    return copies;
  };
  const address = { shown: `/?key=${"k".repeat(43)}`, went: [] as string[] };
  Object.assign(globalThis, {
    history: { replaceState: (_state: unknown, _title: string, path: string) => { address.shown = path; } },
    location: { replace: (path: string) => { address.went.push(path); } },
  });
  document.documentElement.innerHTML = pairingHtml(true, PAGE, "");
  new Function(pairingScript({}))();
  const tick = async () => { refresh(); await Bun.sleep(5); };
  await Bun.sleep(5);
  return { host, answers, asked, copied, address, tick };
}

domTest("the pairing window shows its host what its page was given, and keeps that nowhere in sight", file, async (dom) => {
  const { asked, address } = await open();
  expect(address.shown).toBe("/");
  expect(document.documentElement.outerHTML).not.toContain(PAGE);
  await dom.click("#generate");
  expect(asked.map(({ path }) => path)).toEqual(expect.arrayContaining(["/status", "/code?generation=1", "/qr?generation=1", "/new"]));
  expect(new Set(asked.map(({ shown }) => shown))).toEqual(new Set([PAGE]));
  expect(address.went).toEqual([]);
});

domTest("the code's image is shown from memory, and goes with the code", file, async () => {
  const { host, answers, tick } = await open();
  answers.set("/qr?generation=2", async () => new Response("<svg>é</svg>"));
  host.generation = 2;
  await tick();
  expect([element("qr").getAttribute("src"), element("qr").hidden]).toEqual([`data:image/svg+xml,${encodeURIComponent("<svg>é</svg>")}`, false]);
  host.hasCode = false;
  await tick();
  expect([element("qr").getAttribute("src"), element("qr").hidden]).toEqual([null, true]);
});

domTest("a host that no longer knows the page sends it where it says to open it from Chauffeur", file, async () => {
  const { answers, address, tick } = await open();
  answers.set("/status", async () => { throw new Error("gone"); });
  await tick();
  expect(address.went).toEqual([]);
  answers.set("/status", async () => new Response("", { status: 401 }));
  await tick();
  expect(address.went).toEqual(["/"]);
});

domTest("the pairing window copies its code for a phone that cannot scan", file, async (dom) => {
  const { host, copied, tick } = await open();
  expect(element("code").hidden).toBe(true);
  await dom.click("#copy");
  expect(copied).toEqual(["code 1"]);
  expect(element("code").hidden).toBe(false);
  expect(element("copied").textContent).toContain("Enter the connection code");
  // The page looks at its host again every second: what it said stays.
  await tick();
  expect(element("copied").textContent).toStartWith("Copied.");
  // Used by a phone, or expired.
  host.hasCode = false;
  await tick();
  expect([element("code").value, element("code").hidden, element("copy").hidden, element("copied").textContent]).toEqual(["", true, true, ""]);
});

domTest("a clipboard that refuses leaves the code selected, to copy by hand", file, async (dom) => {
  await open({ copies: false });
  await dom.click("#copy");
  expect(element("copied").textContent).toStartWith("Copy this code,");
  expect(element("code").value).toBe("code 1");
  expect(document.activeElement).toBe(element("code"));
});

domTest("a code read late never takes the place of the one on screen", file, async (dom) => {
  const { host, answers, copied, tick } = await open();
  let late = (_: Response) => {};
  answers.set("/code?generation=2", () => new Promise((resolve) => { late = resolve; }));
  host.generation = 2;
  await tick();
  // Nothing to copy until it is read: neither the code before nor an empty one.
  expect(element("copy").hidden).toBe(true);
  host.generation = 3;
  await tick();
  late(new Response("code 2"));
  await Bun.sleep(5);
  await dom.click("#copy");
  expect(copied).toEqual(["code 3"]);
});

domTest("asking for a new code, or its last second, takes the code away at once", file, async (dom) => {
  const { host, answers, copied, tick } = await open();
  host.expiresAt = Date.now() - 1;
  await tick();
  await dom.click("#copy");
  expect(copied).toEqual([]);
  expect(element("copy").hidden).toBe(true);
  host.expiresAt = Date.now() + 60_000;
  await tick();
  expect(element("copy").hidden).toBe(false);
  answers.set("/new", () => new Promise(() => {}));
  await dom.click("#generate");
  expect([element("code").value, element("copy").hidden]).toEqual(["", true]);
});

domTest("a code that could not be read is asked for again, and a lost host has none", file, async () => {
  const { host, answers, tick } = await open();
  answers.set("/code?generation=2", async () => new Response("", { status: 503 }));
  host.generation = 2;
  await tick();
  expect(element("copy").hidden).toBe(true);
  answers.clear();
  await tick();
  expect([element("code").value, element("copy").hidden]).toEqual(["code 2", false]);
  let late = (_: Response) => {};
  answers.set("/code?generation=3", () => new Promise((resolve) => { late = resolve; }));
  host.generation = 3;
  await tick();
  answers.set("/status", async () => { throw new Error("gone"); });
  await tick();
  late(new Response("code 3"));
  await Bun.sleep(5);
  expect([element("code").value, element("copy").hidden]).toEqual(["", true]);
});
