import { describe, expect, test } from "bun:test";
import { launchFileRules } from "../src/guard/launch-files.ts";

const WS = "/workspaces/ws-1";
const WEB = `${WS}/web`;

/** Whether a rule covers `path`: its own path, one above it, or a pattern. */
function denied(path: string, rules: string[]): boolean {
  return rules.some((rule) => path === rule || path.startsWith(`${rule}/`) || new Bun.Glob(rule).match(path));
}

describe("what an exploration's commands never write", () => {
  test("is what starts programs outside its sandbox, at any depth and in any case a Mac opens it under", () => {
    const rules = launchFileRules([WS, WEB], "darwin");
    for (const path of [
      `${WS}/.chauffeur/plans/plan.md`,
      `${WS}/.mcp.json`,
      `${WS}/.claude/settings.json`,
      `${WEB}/.chauffeur/settings.toml`,
      `${WEB}/.codex/config.toml`,
      `${WEB}/.vibe`,
      `${WEB}/.git`,
      `${WEB}/packages/app/.claude/settings.local.json`,
      `${WS}/new/.git`,
      `${WS}/new/.git/config`,
      `${WEB}/.CoDeX/config.toml`,
      `${WS}/new/.GIT`,
      // The same names to APFS as `.mcp.json` and `.chauffeur`.
      `${WEB}/.mcp.jſon`,
      `${WEB}/.chauﬀeur/settings.toml`,
    ]) {
      expect({ path, denied: denied(path, rules) }).toEqual({ path, denied: true });
    }
  });

  test("leaves the checkout's other files to them", () => {
    const rules = launchFileRules([WS, WEB], "darwin");
    for (const path of [`${WEB}/README.md`, `${WEB}/dist/.next/out`, `${WEB}/.gitignore`, `${WEB}/.github/ci.yml`, `${WEB}/x.git`, `${WEB}/.claude-notes`, `${WEB}/mcp.json`]) {
      expect({ path, denied: denied(path, rules) }).toEqual({ path, denied: false });
    }
  });

  test("covers a repo that lies outside the workspace's folder too", () => {
    const rules = launchFileRules([WS, "/elsewhere/api"], "darwin");
    expect(denied("/elsewhere/api/lib/.codex", rules)).toBe(true);
    expect(denied(`${WEB}/lib/.codex`, rules)).toBe(true);
  });

  test("is told by path only to Linux's sandbox, which drops patterns", () => {
    const rules = launchFileRules([WS, WEB], "linux");
    expect(rules).toEqual([WS, WEB].flatMap((folder) => [".chauffeur", ".codex", ".claude", ".vibe", ".mcp.json", ".git"].map((file) => `${folder}/${file}`)));
  });
});
