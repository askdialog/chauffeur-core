import { expect, spyOn } from "bun:test";
import type { WorkspaceInfo, WorkspaceShareState } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";

domTest("the owner of a live share reads why guests get no new notes, for as long as it lasts", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { setWorkspaceShare } = await import("@/state/workspaceShares");
  const { WorkspaceShareDialog } = await import("./WorkspaceShareDialog");
  const told = "Guests get no new notes: yours take 18.2 MB, more than the 16 MB a share holds; delete some, or move them out of the notes folder";
  const state = (notice?: string): WorkspaceShareState => ({
    workspace: "w1", configured: true, email: "dan@gmail.com", connection: { state: "online" }, past_reviewers: [],
    share: { id: "s1", url: "https://share.test/w/s1", title: "Shop", owner: { name: "Dan", email: "dan@gmail.com" }, guests: [], people: [], team: false, viewers: [], online: true, stopped: false, notice },
  });
  const call = spyOn(client, "call").mockImplementation((async (method: string) => (method === "workspace.share_state" ? state(told) : { chats: [] })) as typeof client.call);
  try {
    await render(<WorkspaceShareDialog workspace={{ id: "w1", slug: "shop", title: null } as unknown as WorkspaceInfo} onClose={() => {}} />);
    await until(() => document.body.textContent?.includes(`${told}.`) ?? false);
    expect(document.querySelector('[data-testid="workspace-share-live"]')?.textContent).toContain("Live");
    await act(async () => setWorkspaceShare(state()));
    expect(document.body.textContent).not.toContain("Guests get no new notes");
  } finally {
    call.mockRestore();
  }
});
