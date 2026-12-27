import { expect } from "bun:test";
import { domTest } from "@/test/dom";

domTest("a long turn's running time reads in minutes and hours", import.meta.path, async ({ render }) => {
  const { WorkingFooter } = await import("./ChatPanel");
  const running = async (seconds: number) => {
    await render(<WorkingFooter working status="working" since={new Date(Date.now() - seconds * 1000).toISOString()} settingUp={false} spared={false} />);
    return document.body.textContent;
  };
  expect(await running(42)).toContain("Working· 42s");
  expect(await running(1350)).toContain("Working· 22m 30s");
  expect(await running(13_507)).toContain("Working· 3h 45m");
});
