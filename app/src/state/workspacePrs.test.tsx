import { expect, mock } from "bun:test";
import { domTest } from "@/test/dom";

const calls: string[] = [];
const inChild = process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`);
if (inChild) {
  mock.module("@/state/app", () => ({
    client: {
      call: async (method: string) => {
        calls.push(method);
        return { workspaces: [] };
      },
    },
    useApp: (select: (state: unknown) => unknown) => select({ connection: { status: "open" } }),
  }));
}

domTest("hiding PR badges keeps merge detection active without loading the full overview", import.meta.path, async ({ render }) => {
  const { useSidebarPrOverview } = await import("./workspacePrs");
  function Sidebar({ badges }: { badges: boolean }) {
    useSidebarPrOverview(badges);
    return null;
  }

  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  await render(<Sidebar badges={false} />);
  expect(calls).toEqual(["pr.check_merges"]);
  await render(<Sidebar badges />);
  expect(calls).toEqual(["pr.check_merges", "pr.overview"]);
});
