import { expect, mock } from "bun:test";
import { domTest } from "@/test/dom";

const done: string[] = [];
let taken = true;

// Declared in the test's own process only, lest the mocks reach other test files.
if (process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`)) {
  mock.module("@/lib/native", () => ({
    macDesktop: true,
    startDictation: async () => {
      done.push("dictation");
      return taken;
    },
  }));
}

domTest("the microphone puts the caret back before macOS listens, and says when it does not", import.meta.path, async ({ render, click }) => {
  const { DictateButton } = await import("./DictateButton");
  const { useToasts } = await import("@/state/toasts");
  const said = () => useToasts.getState().toasts.map(({ message }) => message);
  await render(<DictateButton focus={() => done.push("caret")} />);
  await click('button[title="Dictate"]');
  expect(done).toEqual(["caret", "dictation"]);
  expect(said()).toEqual([]);
  taken = false;
  await click('button[title="Dictate"]');
  expect(said()).toEqual(["Could not start dictation: turn it on in System Settings › Keyboard."]);
});
