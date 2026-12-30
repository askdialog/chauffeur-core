import { expect, test } from "bun:test";
import type { ExtensionInfo, IdentityState } from "@chauffeur/protocol";
import { sharingOffered, signInBannerShown, signInPurpose, visibleExtensions } from "./members";

const extension = (id: "office" | "database"): ExtensionInfo => ({ id, name: id, description: "", publisher: "Chauffeur", version: "1", enabled: true, capabilities: [], package: null });
const identity = (change: Partial<IdentityState>): IdentityState => ({ email: null, team_domain: null, member: false, can_sign_in: true, can_share: true, ...change });

test("outside members the Office is not offered, and members get every extension", () => {
  const all = [extension("database"), extension("office")];
  expect(visibleExtensions(all, false).map((e) => e.id)).toEqual(["database"]);
  expect(visibleExtensions(all, true).map((e) => e.id)).toEqual(["database", "office"]);
});

test("the sign-in banner shows to a signed-out user who can sign in, until it is done", () => {
  expect(signInBannerShown(identity({}), false)).toBe(true);
  expect(signInBannerShown(identity({}), true)).toBe(false);
  expect(signInBannerShown(identity({ email: "a@b.com" }), false)).toBe(false);
  expect(signInBannerShown(identity({ can_sign_in: false }), false)).toBe(false);
  // Before the daemon answered, nothing is known yet.
  expect(signInBannerShown(null, false)).toBe(false);
});

test("the banner only promises sharing when a sharing service is configured", () => {
  expect(signInPurpose(identity({ can_share: false }))).toBe("connect your phone");
  expect(signInPurpose(identity({}))).toBe("share designs and workspaces");
});

test("sharing is offered with a share service only, and once the daemon said there is one", () => {
  expect(sharingOffered(identity({}))).toBe(true);
  expect(sharingOffered(identity({ can_share: false }))).toBe(false);
  expect(sharingOffered(null)).toBe(false);
});
