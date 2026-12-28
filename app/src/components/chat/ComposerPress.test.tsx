import { expect, spyOn } from "bun:test";
import { EditorView } from "@codemirror/view";
import { act, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { domTest } from "@/test/dom";

const file = import.meta.path;

/** A press on `selector`, the focus elsewhere before it: whether its own effect was prevented. */
async function press(selector: string, button = 0) {
  (document.activeElement as HTMLElement | null)?.blur();
  const event = new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  await act(async () => { document.querySelector(selector)!.dispatchEvent(event); });
  return event.defaultPrevented;
}

async function composer(render: (children: ReactNode) => Promise<void>, { draft = "", disabled = false } = {}) {
  const { client } = await import("@/state/app");
  const { drafts } = await import("@/lib/drafts");
  const { ComposerBox } = await import("./ChatPanel");
  spyOn(client, "call").mockResolvedValue({ commands: [] });
  drafts.setText("c1", draft);
  await render(
    <ComposerBox
      draftKey="c1"
      working
      disabled={disabled}
      placeholder="Message the agent…"
      commandsFor={{ workspaceId: "w1", agent: "claude" }}
      connectorSetup={false}
      onSend={async () => {}}
      onInterrupt={() => {}}
      controls={
        <>
          <button type="button" id="model"><b id="model-name">Opus</b></button>
          <span id="cost">$0.21</span>
          {createPortal(<p id="menu-elsewhere">Effort</p>, document.body)}
        </>
      }
    />,
  );
  const view = EditorView.findFromDOM(document.querySelector<HTMLElement>("[data-testid=composer]")!)!;
  return { view, writing: () => document.activeElement === view.contentDOM };
}

domTest("a press anywhere in the composer's box writes in the message, its caret left where it was", file, async ({ render }) => {
  const { view, writing } = await composer(render, { draft: "Hello world" });
  await act(async () => { view.dispatch({ selection: { anchor: 6 } }); });

  // The editor around the text is taller and wider than it: a press there would focus the editor's scroller.
  for (const selector of ["#cost", ".cm-scroller"]) {
    expect(await press(selector)).toBe(true);
    expect(writing()).toBe(true);
    expect(view.state.selection.main.head).toBe(6);
  }
});

domTest("a press on a button of the composer, or on a menu it opened, stays theirs", file, async ({ render }) => {
  const { writing } = await composer(render);
  for (const selector of ["#model", "#model-name", "#menu-elsewhere"]) {
    expect(await press(selector)).toBe(false);
    expect(writing()).toBe(false);
  }
  // The right button opens the page's menu.
  expect(await press("#cost", 2)).toBe(false);
  expect(writing()).toBe(false);
});

domTest("a composer that takes no message takes no press either", file, async ({ render }) => {
  const { writing } = await composer(render, { disabled: true });
  expect(await press("#cost")).toBe(false);
  expect(writing()).toBe(false);
});

domTest("a press beside the text of a draft chat's composer writes in it too", file, async ({ render }) => {
  const { client } = await import("@/state/app");
  const { DraftComposer } = await import("./DraftComposer");
  spyOn(client, "call").mockResolvedValue({ commands: [] });
  await render(<DraftComposer onSubmit={async () => {}} />);
  expect(await press("[data-testid=draft-composer]")).toBe(true);
  expect(document.activeElement).toBe(document.querySelector("textarea"));
});
