import { expect, spyOn } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import type { WorkspaceSession } from "@/state/session";
import { domTest } from "@/test/dom";

domTest("a changed file of a repo renamed on GitHub opens from its folder, which keeps the old name", import.meta.path, async ({ render, click, until }) => {
  const { DiffPanel } = await import("./DiffPanel");
  const { client, useApp } = await import("@/state/app");
  const { emptyWorkspaceLive } = await import("@/lib/workspaceLive");
  const session = { state: emptyWorkspaceLive, subscribe: () => () => {} } as unknown as WorkspaceSession;
  const files = [{ path: "src/orders.ts", old_path: null, status: "modified", additions: 1, deletions: 0, binary: false }];
  const repo = { repo: "shop-data", worktree_id: "t", path: "/workspaces/w/shop-api", branch: "b", base_branch: "main", merge_base: null, ahead: 1, patch: "", truncated: false, files };
  const rpc = spyOn(client, "call").mockImplementation(async () => ({ repos: [repo] }));
  await render(<DiffPanel workspace={{ id: "w", state: "ready", worktrees: [] } as unknown as WorkspaceInfo} session={session} />);
  await until(() => !!document.querySelector('[data-testid="diff-open-file"]'));
  await click('[data-testid="diff-open-file"]');
  expect(useApp.getState().filesRequest.w).toMatchObject({ kind: "open", path: "shop-api/src/orders.ts" });
  await render(null);
  rpc.mockRestore();
});
