import { expect } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("a refused archive says an agent works while only its subagent does", import.meta.path, async ({ render }) => {
  const { ArchiveDialog } = await import("./ArchiveDialog");
  const workspace = { id: "w", slug: "w", title: "Prices", state: "ready", activity: "idle", running_tasks: 1 } as WorkspaceInfo;
  const refusal = "a subagent is working in w: stop it or archive with force";
  await render(<ArchiveDialog open onClose={() => {}} workspace={workspace} refusal={refusal} />);
  const text = document.querySelector('[role="dialog"]')?.textContent;
  expect(text).toContain("An agent is working in this workspace.");
  expect(text).toContain(refusal);
  expect(document.querySelector('[data-testid="archive-anyway"]')).not.toBeNull();
});
