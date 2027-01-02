import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

test("a personal account sees shared designs and a work account sees its own domain", async () => {
  const browser = new Window();
  const globals = { window: browser, document: browser.document, localStorage: browser.localStorage, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const { DesignPicker } = await import("./DesignPicker");
  const { client, useApp } = await import("@/state/app");
  const before = useApp.getState();
  const rpc = spyOn(client, "call").mockResolvedValue({ designs: [] });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const identity = { email: "reader@gmail.com", member: false, team_domain: null, can_sign_in: true, can_share: true };
  try {
    useApp.setState({ identity, workspaces: {}, chats: {} });
    await act(async () => root.render(<DesignPicker design={null} onPick={() => {}} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="create-design-add"]')!.click());
    expect(document.body.textContent).toContain("Shared with you");
    expect(document.body.textContent).not.toContain("Team");
    await act(async () => useApp.setState({ identity: { ...identity, email: "reader@example.org", team_domain: "example.org" } }));
    expect(document.body.textContent).toContain("example.org");
  } finally {
    await act(() => root.unmount());
    rpc.mockRestore();
    useApp.setState(before);
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
