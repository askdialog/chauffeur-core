import { expect, jest, mock } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";

for (const kind of ["code", "response"]) {
  domTest(`copying the ${kind} confirms success and reports a refusal or timeout`, import.meta.path, async ({ render, click }) => {
    const { CopyCodeButton } = await import("./CopyCodeButton");
    const { CopyMessageButton } = await import("./CopyMessageButton");
    const { useToasts } = await import("@/state/toasts");
    const Button = kind === "code" ? CopyCodeButton : CopyMessageButton;
    const writeText = mock(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText } });
    await render(<Button text={"first line\nsecond line"} />);
    const button = document.querySelector("button")!;
    const copied = () => kind === "code" ? button.textContent : button.title;
    const errors = () => useToasts.getState().toasts.filter(t => t.level === "error" && t.message.startsWith(`Could not copy the ${kind}`));
    jest.useFakeTimers();
    try {
      await click("button");
      expect(copied()).toBe("Copied");
      expect(writeText).toHaveBeenCalledWith("first line\nsecond line");
      await act(async () => { jest.advanceTimersByTime(1500); });
      writeText.mockRejectedValueOnce(new Error("denied"));
      await click("button");
      expect(copied()).not.toBe("Copied");
      expect(errors()).toHaveLength(1);
      writeText.mockImplementationOnce(() => new Promise<void>(() => {}));
      await click("button");
      await act(async () => { jest.advanceTimersByTime(2000); });
      expect(errors()).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });
}
