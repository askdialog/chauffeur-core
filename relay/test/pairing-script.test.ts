// The pairing page's script on a page of its own, with no browser: what its list of phones shows, and
// what it asks the host.
import { expect, test } from "bun:test";
import { pairingScript } from "../src/pairing-page";

class Element {
  children: Element[] = [];
  className = ""; content = ""; id = ""; value = "";
  dataset: Record<string, string> = {};
  hidden = false; disabled = false;
  classList = { toggle() {} };
  onclick?: () => unknown;
  private text = "";
  constructor(readonly tag: string, private readonly hold: (element?: Element) => void) {}
  get textContent(): string { return [this.text, ...this.children.map((child) => child.textContent)].filter(Boolean).join(" | "); }
  set textContent(text: string) { this.text = text; this.children = []; }
  append(...children: Element[]) { this.children.push(...children); }
  // What had the keyboard is gone, and the keyboard with it.
  replaceChildren() { this.children = []; this.hold(undefined); }
  querySelectorAll(tag: string): Element[] { return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
  focus() { this.hold(this); }
  remove() {} setAttribute() {} removeAttribute() {} toggleAttribute() {}
}

const phone = { id: "phone 1", name: "Pixel", peer_id: "12D3KooWabcdefgh", relay: "wss://relay.example", connected: true };

async function openPage(devices = [phone]) {
  const host = { devices, revokes: true, answers: true, sent: [] as string[] };
  const elements = new Map<string, Element>();
  let held: Element | undefined;
  let tick: () => Promise<void> = async () => {};
  const create = (tag: string) => new Element(tag, (element) => { held = element; });
  const document = {
    get activeElement() { return held; },
    documentElement: {}, createElement: create, querySelector: () => create("meta"), querySelectorAll: () => [],
    getElementById: (id: string) => elements.get(id) ?? elements.set(id, create(id)).get(id),
  };
  const fetch = async (path: string, init?: RequestInit) => {
    if (init?.method !== "POST") {
      if (!host.answers) throw new Error("no answer");
      return Response.json({ status: "", generation: 0, peer: "", devices: host.devices });
    }
    host.sent.push(path);
    if (host.revokes) host.devices = host.devices.filter((device) => path !== `/forget?device=${encodeURIComponent(device.id)}`);
    return new Response(null, { status: host.revokes ? 200 : 503 });
  };
  // As in the app's window, `confirm()` shows nothing and answers no.
  const given = {
    document, fetch, history: { replaceState() {} }, navigator: { language: "en" }, location: { replace() {} },
    setInterval: (run: () => Promise<void>) => { tick = run; }, confirm: () => false,
  };
  new Function(...Object.keys(given), pairingScript({}))(...Object.values(given));
  const list = document.getElementById("devices")!;
  await Bun.sleep(1);
  return {
    host, tick: () => tick(), shown: () => list.textContent, keyboard: () => held?.textContent,
    press: async (label: string) => { await list.querySelectorAll("button").find((button) => button.textContent === label && !button.disabled)!.onclick!(); },
  };
}

const question = "Revoke this connection? This phone will need your approval to reconnect. | Revoke | Cancel";

test("a phone is revoked once the user confirms it in its row", async () => {
  const { host, shown, press, keyboard } = await openPage();
  expect(shown()).toBe("▯ | Pixel | Connected | abcdefgh · Cloud connection | Revoke");

  await press("Revoke");
  expect(shown()).toBe(`▯ | Pixel | Connected | abcdefgh · Cloud connection | ${question}`);
  expect(keyboard()).toBe("Cancel");
  expect(host.sent).toEqual([]);

  await press("Revoke");
  expect(host.sent).toEqual(["/forget?device=phone%201"]);
  expect(shown()).toBe("No paired devices yet.");
});

test("a phone stays when the user cancels, and its question stays while its state changes", async () => {
  const { host, tick, shown, press, keyboard } = await openPage();
  await press("Revoke");
  host.devices = [{ ...phone, connected: false }];
  await tick();
  expect(shown()).toBe(`▯ | Pixel | Paired | abcdefgh · Cloud connection | ${question}`);
  expect(keyboard()).toBe("Cancel");

  await press("Cancel");
  expect(shown()).toBe("▯ | Pixel | Paired | abcdefgh · Cloud connection | Revoke");
  expect(keyboard()).toBe("Revoke");
  expect(host.sent).toEqual([]);
});

test("a phone that could not be revoked says so until the user tries again", async () => {
  const { host, tick, shown, press } = await openPage();
  host.revokes = false;
  await press("Revoke");
  await press("Revoke");
  await tick();
  expect(shown()).toContain("This phone could not be revoked. Try again. | Revoke | Cancel");

  host.revokes = true;
  await press("Revoke");
  expect(host.sent).toHaveLength(2);
  expect(shown()).toBe("No paired devices yet.");
});

test("once a phone is revoked, another can be, even while the host does not answer", async () => {
  const { host, tick, shown, press } = await openPage([phone, { ...phone, id: "phone 2", name: "Galaxy" }]);
  await press("Revoke");
  host.answers = false;
  await press("Revoke");
  await tick();
  expect(shown()).toBe("▯ | Galaxy | Connected | abcdefgh · Cloud connection | Revoke");
  await press("Revoke");
  expect(shown()).toContain(`Galaxy | Connected | abcdefgh · Cloud connection | ${question}`);
});
