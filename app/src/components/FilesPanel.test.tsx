import { expect, spyOn } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("a file deleted since is said to be gone when its default app is asked for it, a refused one is an error", import.meta.path, async ({ render, click, until }) => {
  const { client, openFile } = await import("@/state/app");
  const { dismissToast, useToasts } = await import("@/state/toasts");
  const { RpcCallError } = await import("@/lib/rpc");
  const { WorkspaceSession } = await import("@/state/session");
  const { FilesPanel } = await import("./FilesPanel");
  const workspace = { id: "w1", slug: "w1", path: "/Users/me/chauffeur/workspaces/w1", worktrees: [] } as unknown as WorkspaceInfo;
  let answer = { code: 404, message: "web/demo.mp4 not found" };
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "files.list") return { roots: [{ name: "web", repo: "web", files: ["demo.mp4"], truncated: false }] };
    if (method === "files.read") return { path: "web/demo.mp4", kind: "media", mime: "video/mp4", text: null, base64: null, size: 1, version: "1", read_only: false, preview_url: null };
    throw new RpcCallError(method, answer);
  });
  const session = new WorkspaceSession(workspace.id);
  const openIt = 'button[title^="Open it in the system"]';
  try {
    openFile(workspace.id, "web/demo.mp4");
    await render(<FilesPanel workspace={workspace} session={session} visible />);
    await until(() => !!document.querySelector(openIt));
    await click(openIt);
    await until(() => useToasts.getState().toasts.length > 0);
    expect(call).toHaveBeenCalledWith("files.open", { workspace: "w1", path: "web/demo.mp4" });
    expect(useToasts.getState().toasts).toMatchObject([{ level: "info", message: "web/demo.mp4 is no longer in this workspace" }]);
    dismissToast(useToasts.getState().toasts[0].id);
    answer = { code: 409, message: "web is a symlink, not the web folder: refused" };
    await click(openIt);
    await until(() => useToasts.getState().toasts.length > 0);
    expect(useToasts.getState().toasts).toMatchObject([{ level: "error", message: `Could not open demo.mp4: ${answer.message}` }]);
  } finally {
    session.close();
    call.mockRestore();
  }
});
