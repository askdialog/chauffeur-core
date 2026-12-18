import { expect, spyOn } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";

const file = import.meta.path;

async function press(key: string, shiftKey = false) {
  const textarea = document.querySelector("textarea")!;
  await act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  });
}

domTest("a draft chat's composer sends its first message on Enter, never on Shift+Enter", file, async ({ render, fill, until }) => {
  const { client } = await import("@/state/app");
  const { DraftComposer } = await import("./DraftComposer");
  const call = spyOn(client, "call").mockResolvedValue({ commands: [] });
  const sent: Array<{ text: string; mode: string | null }> = [];
  try {
    await render(<DraftComposer onSubmit={async (message) => { sent.push({ text: message.text, mode: message.mode }); }} />);
    await fill("textarea", "Explain DEC-412");
    await press("Enter", true);
    expect(sent).toEqual([]);
    await press("Enter");
    await until(() => sent.length === 1);
    expect(sent[0]).toEqual({ text: "Explain DEC-412", mode: "auto" });
    await until(() => document.querySelector("textarea")!.value === "");
  } finally { call.mockRestore(); }
});

domTest("a read-only draft (an exploration) picks no permission mode, and a refused send keeps the draft", file, async ({ render, fill, until }) => {
  const { client } = await import("@/state/app");
  const { DraftComposer } = await import("./DraftComposer");
  const call = spyOn(client, "call").mockResolvedValue({ commands: [] });
  const modes: Array<string | null> = [];
  try {
    await render(<DraftComposer readOnly onSubmit={async (message) => { modes.push(message.mode); throw new Error("refused"); }} />);
    await fill("textarea", "What's the current state?");
    await press("Enter");
    await until(() => modes.length === 1);
    expect(modes).toEqual([null]);
    expect(document.querySelector("textarea")!.value).toBe("What's the current state?");
    expect(document.body.textContent).toContain("Read-only");
  } finally { call.mockRestore(); }
});
