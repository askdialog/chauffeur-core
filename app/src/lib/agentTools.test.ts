import { expect, test } from "bun:test";
import type { Tool } from "@chauffeur/protocol";
import { lastUse, toolNeedsUser, toolState } from "./agentTools";

const linear = (more: Partial<Tool> = {}): Tool => ({ id: "linear", name: "Linear", about: "Issues and projects", status: "off", level: "write", ...more });

test("a tool says what it brings, whom it waits for, whose it is, or why it stopped, and whether it waits for the user", () => {
  for (const [more, says, waits] of [
    [{}, "Issues and projects.", false],
    [{ status: "connecting" }, "Waiting for Linear…", false],
    [{ status: "on" }, "Connected.", false],
    [{ status: "on", account: "nadia@team.example" }, "Connected as nadia@team.example.", false],
    [{ status: "expired" }, "Linear signed you out: your agents can no longer use it.", true],
    [{ status: "failed" }, "Could not connect Linear.", true],
    [{ status: "failed", error: "Could not connect Linear. Try signing in again." }, "Could not connect Linear. Try signing in again.", true],
    // A sign-in to write in it went wrong: agents still read.
    [{ status: "on", level: "read", error: "Could not connect Linear. Try signing in again." }, "Could not connect Linear. Try signing in again. It is still read only.", true],
  ] as Array<[Partial<Tool>, string, boolean]>) {
    expect([toolState(linear(more)), toolNeedsUser(linear(more))]).toEqual([says, waits]);
  }
});

test("its last use names the workspace as it is shown, or by its folder once it is gone, and says nothing when there was none", () => {
  const now = Date.parse("2027-01-02T10:12:00Z");
  const used = (workspace: string) => linear({ status: "on", last_used: { at: "2027-01-02T10:00:00Z", workspace } });
  const workspaces = [{ slug: "calm-river", title: "Coupon stacking rules" }, { slug: "price-filter", title: null }];
  expect(lastUse(used("calm-river"), workspaces, now)).toBe("Used 12m ago in Coupon stacking rules.");
  expect(lastUse(used("price-filter"), workspaces, now)).toBe("Used 12m ago in price-filter.");
  expect(lastUse(used("old-one"), workspaces, now)).toBe("Used 12m ago in old-one.");
  expect(lastUse(linear({ status: "on" }), workspaces, now)).toBeNull();
  expect(lastUse({ ...used("calm-river"), status: "expired" }, workspaces, now)).toBeNull();
});
