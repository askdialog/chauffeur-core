import { expect, jest, mock } from "bun:test";
import { domTest } from "@/test/dom";

domTest("Mac copy tries native first and falls back after refusal or two seconds", import.meta.path, async () => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  const invoke = mock(async (_command: string, _args: unknown) => {});
  window.__TAURI_INTERNALS__ = { invoke };
  const writeText = mock(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText } });
  const { copyText } = await import("./copyText");
  await copyText("one", "<b>one</b>");
  expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual(["copy_text", { plain: "one", html: "<b>one</b>" }]);
  expect(writeText).not.toHaveBeenCalled();

  invoke.mockRejectedValueOnce(new Error("denied"));
  await copyText("two");
  expect(writeText).toHaveBeenCalledWith("two");

  jest.useFakeTimers();
  try {
    invoke.mockImplementationOnce(() => new Promise<void>(() => {}));
    const pending = copyText("three");
    jest.advanceTimersByTime(1999);
    expect(writeText).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await pending;
    expect(writeText).toHaveBeenCalledWith("three");
  } finally {
    jest.useRealTimers();
  }

  invoke.mockRejectedValueOnce(new Error("denied"));
  writeText.mockRejectedValueOnce(new Error("browser denied"));
  await expect(copyText("four")).rejects.toThrow("browser denied");
});
