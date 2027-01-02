import { expect, spyOn, test } from "bun:test";
import { act, useRef, useState } from "react";
import { domTest } from "@/test/dom";
import { createPortal } from "react-dom";
import { Field, Modal, Popover, Select } from "./ui";

domTest("an autofocus modal contains keyboard focus and restores its trigger", import.meta.path, async ({ render, click }) => {
  function Page() {
    const [open, setOpen] = useState(false);
    return <><button id="trigger" onClick={() => setOpen(true)}>Open</button><Modal open={open} onClose={() => setOpen(false)} title={<span>Settings</span>}><input id="last" autoFocus /></Modal></>;
  }
  await render(<Page />);
  document.getElementById("trigger")!.focus();
  await click("#trigger");
  const modal = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(modal.getAttribute("aria-modal")).toBe("true");
  expect(document.getElementById(modal.getAttribute("aria-labelledby")!)?.textContent).toBe("Settings");
  expect(modal.contains(document.activeElement)).toBe(true);
  expect(document.getElementById("trigger")!.parentElement!.inert).toBe(true);
  document.getElementById("last")!.focus();
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true })); });
  expect(document.activeElement?.id).toBe("last");
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement?.id).toBe("trigger");
  expect(document.getElementById("trigger")!.parentElement!.inert).toBe(false);
});

domTest("fields name nested inputs without replacing explicit accessible names", import.meta.path, async ({ render }) => {
  await render(<Field label="Daemon port" hint="Used after restart"><div><input id="port" type="number" /><input id="named" aria-label="Custom name" /></div></Field>);
  const input = document.getElementById("port")!;
  expect(document.getElementById(input.getAttribute("aria-labelledby")!)?.textContent).toBe("Daemon port");
  expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Used after restart");
  expect(document.getElementById("named")?.getAttribute("aria-label")).toBe("Custom name");
  expect(document.getElementById("named")?.hasAttribute("aria-labelledby")).toBe(false);
});

domTest("a nested modal restores its parent while leaving the application inert", import.meta.path, async ({ render, click }) => {
  function Page() {
    const [child, setChild] = useState(false);
    return <><button id="background">Background</button><Modal open onClose={() => {}} title="Parent"><button id="nested" onClick={() => setChild(true)}>Nested</button><Modal open={child} onClose={() => setChild(false)} title="Child"><input id="child" /></Modal></Modal></>;
  }
  await render(<Page />);
  document.getElementById("nested")!.focus();
  await click("#nested");
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.activeElement?.id).toBe("nested");
  expect(document.getElementById("background")!.parentElement!.inert).toBe(true);
});

domTest("Tab cycles across the dialog and portalled feedback without leaving the page", import.meta.path, async ({ render }) => {
  await render(<>{createPortal(<div data-global-feedback><button id="feedback">Dismiss</button><details><summary id="help">Help</summary></details></div>, document.body)}<Modal open title="Settings" onClose={() => {}}><input id="last-control" /></Modal></>);
  document.getElementById("last-control")!.focus();
  const press = async (shiftKey = false) => { await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true })); }); };
  await press();
  expect(document.activeElement?.id).toBe("feedback");
  await press();
  expect(document.activeElement?.id).toBe("help");
  await press();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  await press(true);
  expect(document.activeElement?.id).toBe("help");
  await press(true);
  expect(document.activeElement?.id).toBe("feedback");
  await press(true);
  expect(document.activeElement?.id).toBe("last-control");
});

domTest("a long menu opens on its value and follows the keyboard, and never scrolls under the mouse", import.meta.path, async ({ render, click, until }) => {
  const scrolled: string[] = [];
  const scroll = spyOn(window.HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    scrolled.push(this.dataset.value ?? "");
  });
  try {
    const options = Array.from({ length: 40 }, (_, i) => ({ value: `v${i}`, label: `Option ${i}` }));
    await render(<Select value="v30" options={options} onChange={() => {}} title="Pick" testId="pick" />);
    await click('[data-testid="pick"]');
    await until(() => document.activeElement?.getAttribute("role") === "listbox");
    expect(scrolled).toEqual(["v30"]);
    await act(async () => { document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(scrolled).toEqual(["v30", "v31"]);
    await act(async () => { document.querySelector('[data-value="v3"]')?.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true })); });
    expect(document.activeElement?.getAttribute("aria-activedescendant")).toBe("select-option-3");
    expect(scrolled).toEqual(["v30", "v31"]);
  } finally {
    scroll.mockRestore();
  }
});

domTest("the keys an open menu takes stop there, not in the form around it", import.meta.path, async ({ render, click, until }) => {
  const heard: string[] = [];
  const options = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
  await render(
    <div onKeyDown={(event) => heard.push(event.key)}>
      <Select value="a" options={options} onChange={() => {}} title="Pick" testId="pick" />
    </div>,
  );
  const press = async (key: string) => {
    if (document.activeElement?.getAttribute("role") !== "listbox") {
      await click('[data-testid="pick"]');
      await until(() => document.activeElement?.getAttribute("role") === "listbox");
    }
    await act(async () => { document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key, metaKey: true, bubbles: true })); });
  };
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "k", "Enter", " ", "Tab"]) await press(key);
  expect(heard).toEqual(["k"]);
});

domTest("a menu opened from a panel takes its clicks and Escape first, then the panel does", import.meta.path, async ({ render, click }) => {
  const picked: string[] = [];
  function Page() {
    const [open, setOpen] = useState(true);
    const anchor = useRef<HTMLButtonElement>(null);
    const options = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
    return <>
      <button ref={anchor}>Panel</button>
      {open && <Popover anchor={anchor} width={200} height={100} onClose={() => setOpen(false)} testId="panel"><Select value="a" options={options} onChange={(value) => picked.push(value)} testId="pick" /></Popover>}
    </>;
  }
  await render(<Page />);
  const shown = () => [document.querySelector('[data-testid="panel"]'), document.querySelector("[role=listbox]")].map(Boolean);
  const press = (target: EventTarget, event: Event) => act(async () => void target.dispatchEvent(event));
  await click('[data-testid="pick"]');
  await press(document.querySelector('[data-value="b"]')!, new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  expect(shown()).toEqual([true, true]);
  await click('[role=option][data-value="b"]');
  expect([picked, shown()]).toEqual([["b"], [true, false]]);
  await click('[data-testid="pick"]');
  for (const left of [[true, false], [false, false]]) {
    await press(window, new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(shown()).toEqual(left);
  }
});

domTest("a letter goes to the next choice that starts with it", import.meta.path, async ({ render, click, until }) => {
  await render(<Select value="Paris" options={["Paris", "Porto", "Rome", "Prague"].map((label) => ({ value: label, label }))} onChange={() => {}} testId="pick" />);
  await click('[data-testid="pick"]');
  await until(() => document.activeElement?.getAttribute("role") === "listbox");
  const on = async (key: string) => {
    await act(async () => void document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));
    return document.getElementById(document.activeElement?.getAttribute("aria-activedescendant") ?? "")?.textContent;
  };
  expect([await on("p"), await on("P"), await on("p"), await on("r"), await on("z")]).toEqual(["Porto", "Prague", "Paris", "Rome", "Rome"]);
});

domTest("Tab closes an open menu and goes on from its button", import.meta.path, async ({ render, click, until }) => {
  await render(<Select value="a" options={[{ value: "a", label: "A" }]} onChange={() => {}} testId="pick" />);
  await click('[data-testid="pick"]');
  await until(() => document.activeElement?.getAttribute("role") === "listbox");
  const tab = new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => void document.activeElement?.dispatchEvent(tab));
  expect([tab.defaultPrevented, document.querySelector("[role=listbox]"), document.activeElement?.getAttribute("data-testid")]).toEqual([false, null, "pick"]);
});

test("the app opens its own menus, never the system's", async () => {
  const native: string[] = [];
  for await (const file of new Bun.Glob("**/*.tsx").scan(`${import.meta.dir}/..`)) {
    if (!file.endsWith(".test.tsx") && /<(select|datalist)\b/.test(await Bun.file(`${import.meta.dir}/../${file}`).text())) native.push(file);
  }
  expect(native).toEqual([]);
});
