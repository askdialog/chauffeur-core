import { expect, spyOn } from "bun:test";
import type { SearchStatus } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const status = (semantic: SearchStatus["semantic"]): SearchStatus => ({ semantic, model: "embeddinggemma", embedded: 10, total: 10 });
const footer = () => document.querySelector('[data-testid="semantic-status"]')?.textContent;

for (const { name, semantic, says } of [
  { name: "before anything is typed, the search says it takes the user's own words", semantic: "ready", says: "Describe it in your own words" },
  { name: "before anything is typed, the search offers the model it still needs for meaning", semantic: "no_model", says: "Keywords only: search by meaning needs embeddinggemma (621 MB).Download" },
] as const) {
  domTest(name, file, async ({ render, until }) => {
    const { client, useApp } = await import("@/state/app");
    const { QuickSwitcher } = await import("./QuickSwitcher");
    const call = spyOn(client, "call").mockImplementation(async (method) => (method === "search.status" ? status(semantic) : null));
    useApp.setState({ switcherOpen: true, workspaces: {} });
    try {
      await render(<QuickSwitcher />);
      await until(() => !!footer()?.startsWith(says));
      expect(footer()).toStartWith(says);
    } finally {
      call.mockRestore();
    }
  });
}

for (const [semantic, leads] of [["no_ollama", "local-models"], ["disabled", "search"]] as const) {
  domTest(`from a search whose meaning is ${semantic}, Settings opens where that is set right`, file, async ({ render, click, until }) => {
    const { client, useApp } = await import("@/state/app");
    const { QuickSwitcher } = await import("./QuickSwitcher");
    spyOn(client, "call").mockImplementation(async (method) => (method === "search.status" ? status(semantic) : null));
    useApp.setState({ switcherOpen: true, workspaces: {} });
    await render(<QuickSwitcher />);
    await until(() => !!footer()?.endsWith("Settings"));
    await click('[data-testid="semantic-status"] button');
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsSection: leads });
  });
}
