import { expect, test } from "bun:test";
import type { AgentUsage } from "@chauffeur/protocol";
import { agentsText, codeText, connectionsText, LINES, linesUnder, needsOf, type Standing, together } from "./essentials";

const agent = (kind: AgentUsage["agent"], account: AgentUsage["account"]) => ({ agent: kind, account }) as AgentUsage;
const standing = (change: Partial<Standing> = {}): Standing => ({
  usage: [agent("claude", "signed_in"), agent("codex", "signed_in"), agent("vibe", "signed_in")], forge: "github", forgeAccount: { account: "nadia-acme" }, forgeLogin: "nadia-acme",
  repos: ["shop-web", "shop-api"], linear: "connected", slack: "connected", phone: "connected", bannersBlocked: false, ...change,
});
const broken = standing({ usage: [agent("claude", "signed_out"), agent("codex", "signed_out")], forgeAccount: { account: null }, linear: "refused", slack: "signed_out", bannersBlocked: true });

test("what stopped working waits for the user, in this order; what they never connected does not", () => {
  expect(needsOf(standing())).toEqual([]);
  expect(needsOf(broken).map(({ title }) => title)).toEqual([
    "Claude and Codex are signed out", "GitHub is disconnected", "Linear refuses your key", "Slack is signed out", "macOS hides Chauffeur's notifications",
  ]);
  expect(needsOf(standing({ forgeAccount: { account: null }, forgeLogin: null, linear: null, slack: null, usage: null }))).toEqual([]);
});

test("without the network, GitHub is not told disconnected", () => {
  const offline = standing({ forgeAccount: { account: null, unanswered: true } });
  expect(needsOf(offline)).toEqual([]);
  expect(codeText(offline)).toBe("GitHub does not answer. Each workspace starts with shop-web and shop-api.");
});

test("Essentials holds in eight lines whatever waits, and still speaks of everything", () => {
  const needs = needsOf(broken);
  for (let mask = 0; mask < 2 ** needs.length; mask++) {
    const some = needs.filter((_, i) => mask & (1 << i));
    const lines = linesUnder(some);
    expect(some.length + lines.length).toBeLessThanOrEqual(8);
    expect(new Set([...some.map(({ line }) => line), ...lines]).size).toBe(LINES.length);
  }
});

test("where everything stands, in words", () => {
  expect([[], ["Claude"], ["Claude", "Codex"], ["Claude", "Codex", "Vibe"]].map(together)).toEqual(["", "Claude", "Claude and Codex", "Claude, Codex and Vibe"]);
  expect([agentsText(standing()), agentsText(broken), agentsText(standing({ usage: null }))]).toEqual(["Claude, Codex and Vibe are connected.", "None is connected.", "Asking them…"]);
  expect(codeText(standing())).toBe("GitHub is connected. Each workspace starts with shop-web and shop-api.");
  expect(codeText(standing({ forge: "gitlab", forgeAccount: { account: null }, repos: [] }))).toBe("GitLab is not connected. No repo is added by default.");
  expect(codeText(standing({ forgeAccount: null, repos: ["a", "b", "c", "d"] }))).toBe("Each workspace starts with a, b and 2 more.");
  expect(connectionsText(standing())).toBe("Linear, Slack and your phone are connected.");
  expect(connectionsText(standing({ linear: null, slack: null }))).toBe("Your phone is connected.");
  expect(connectionsText(standing({ linear: null, slack: null, phone: null }))).toBe("Nothing is connected yet.");
});

test("what does not answer, or not yet, is not told disconnected", () => {
  const unknown = (kind: AgentUsage["agent"], error: string | null) => ({ agent: kind, account: "unknown", error }) as AgentUsage;
  // Vibe is not on this machine: the daemon gives no error for it.
  const offline = [unknown("claude", "no answer after 20 s"), unknown("codex", "no answer after 20 s"), unknown("vibe", null)];
  expect(agentsText(standing({ usage: offline }))).toBe("Claude and Codex do not answer.");
  expect(agentsText(standing({ usage: [agent("claude", "signed_in"), ...offline.slice(1)] }))).toBe("Claude is connected. Codex does not answer.");
  const none = { linear: null, slack: null, phone: null };
  const said: [change: Partial<Standing>, text: string][] = [
    [{ linear: "silent", slack: "silent" }, "Linear and Slack do not answer."], [{ linear: "silent", slack: "connected" }, "Slack is connected. Linear does not answer."],
    [{ phone: "silent" }, "Phone access does not answer."], [{ phone: "paired" }, "Your phone is paired."],
    [{ linear: "connected", phone: "paired" }, "Linear is connected. Your phone is paired."], [{ linear: "asking" }, "Asking them…"], [{ linear: "asking", slack: "connected" }, "Slack is connected."],
  ];
  for (const [change, text] of said) expect(connectionsText(standing({ ...none, ...change }))).toBe(text);
});

test("Essentials only warns about agents that were in use", () => {
  const usage = [{ ...agent("claude", "signed_out"), used: false }, { ...agent("codex", "signed_out"), used: true }];
  expect(needsOf(standing({ usage })).map(({ title }) => title)).toEqual(["Codex is signed out"]);
});
