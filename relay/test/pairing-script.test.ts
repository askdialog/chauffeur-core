// The pairing page's script on a page of its own, with no browser: what its list of phones shows, and
// what it asks the host.
import { expect, test } from "bun:test";
import { pairingScript } from "../src/pairing-page";

class Element {
  children: Element[] = [];
  className = ""; content = ""; value = "";
  hidden = false; disabled = false;
  classList = { toggle() {} };
  onclick?: () => unknown;
  private text = "";
  constructor(readonly tag: string, private readonly focused: (element: Element) => void) {}
  get textContent(): string { return [this.text, ...this.children.map((child) => child.textContent)].filter(Boolean).join(" | "); }
  set textContent(text: string) { this.text = text; this.children = []; }
  get lastChild() { return this.children.at(-1); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  focus() { this.focused(this); }
  remove() {} setAttribute() {} removeAttribute() {} toggleAttribute() {}
}

const phone = { id: "phone 1", name: "Pixel", peer_id: "12D3KooWabcdefgh", relay: "wss://relay.example", connected: true };

async function openPage() {
  const host = { devices: [phone], answers: true, sent: [] as string[] };
  const elements = new Map<string, Element>();
  let focused: Element | undefined;
  let tick: () => Promise<void> = async () => {};
  const create = (tag: string) => new Element(tag, (element) => { focused = element; });
  const document = {
    documentElement: {}, createElement: create, querySelector: () => create("meta"), querySelectorAll: () => [],
    getElementById: (id: string) => elements.get(id) ?? elements.set(id, create(id)).get(id),
  };
  const fetch = async (path: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ status: "", generation: 0, peer: "", devices: host.devices });
    host.sent.push(path);
    if (host.answers) host.devices = [];
    return new Response(null, { status: host.answers ? 200 : 503 });
  };
  // As in the app's window, `confirm()` shows nothing and answers no.
  const given = {
    document, fetch, history: { replaceState() {} }, navigator: { language: "en" }, location: { replace() {} },
    setInterval: (run: () => Promise<void>) => { tick = run; }, confirm: () => false,
  };
  new Function(...Object.keys(given), pairingScript({}))(...Object.values(given));
  const list = document.getElementById("devices")!;
  const buttons = () => list.children.flatMap((row) => row.children).filter((child) => child.tag === "button");
  await Bun.sleep(1);
  return {
    host, tick: () => tick(), shown: () => list.textContent, focused: () => focused?.textContent,
    press: async (label: string) => { await buttons().find((button) => button.textContent === label && !button.disabled)!.onclick!(); },
  };
}

test("a phone is revoked once the user confirms it in its row", async () => {
  const { host, shown, press, focused } = await openPage();
  expect(shown()).toBe("▯ | Pixel | Connected | abcdefgh · Cloud connection | Revoke");

  await press("Revoke");
  expect(shown()).toBe("▯ | Pixel | Connected | Revoke this connection? This phone will need your approval to reconnect. | Revoke | Cancel");
  expect(focused()).toBe("Cancel");
  expect(host.sent).toEqual([]);

  await press("Revoke");
  expect(host.sent).toEqual(["/forget?device=phone%201"]);
  expect(shown()).toBe("No paired devices yet.");
});

test("a phone stays when the user cancels, and its question stays while its state changes", async () => {
  const { host, tick, shown, press, focused } = await openPage();
  await press("Revoke");
  host.devices = [{ ...phone, connected: false }];
  await tick();
  expect(shown()).toContain("Pixel | Paired | Revoke this connection?");

  await press("Cancel");
  expect(shown()).toBe("▯ | Pixel | Paired | abcdefgh · Cloud connection | Revoke");
  expect(focused()).toBe("Revoke");
  expect(host.sent).toEqual([]);
});

test("a phone that could not be revoked says so until the user tries again", async () => {
  const { host, tick, shown, press } = await openPage();
  host.answers = false;
  await press("Revoke");
  await press("Revoke");
  await tick();
  expect(shown()).toContain("The action failed. Please try again. | Revoke | Cancel");

  host.answers = true;
  await press("Revoke");
  expect(host.sent).toHaveLength(2);
  expect(shown()).toBe("No paired devices yet.");
});
