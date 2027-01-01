import { describe, expect, test } from "bun:test";
import { UNATTENDED_DENIAL, UNATTENDED_TOOL_DENIAL, unattendedRefusal, unattendedToolRefusal } from "../src/guard/unattended-guard.ts";
import { hookSetup, hookCommandLine, preToolUseAnswer } from "../src/agents/codex/hook.ts";
import { buildHooks } from "../src/agents/claude/hooks.ts";
import { decide } from "../src/agents/acp/permissions.ts";
import { parseStartParams } from "../src/dispatch.ts";

const PROTECTED = ["main", "master", "release"];

describe("the guard of a review fix's chat", () => {
  test("lets the agent work on its own branch and open a draft", () => {
    for (const command of [
      "git add -A && git commit -m 'fix(reviews): check before review'",
      "git push -u origin HEAD",
      "git push origin justincuzin/review-fix-schema",
      "git push --force-with-lease origin HEAD:justincuzin/review-fix-schema",
      "git push",
      "git push -o ci.skip origin HEAD",
      "git -c push.autoSetupRemote=true push",
      "git config push.default current && git push -u origin HEAD",
      "git config user.name Reviewer",
      "git config --get remote.origin.url",
      "chauffeur worktree add --repo web",
      "git rebase origin/main",
      "gh pr create --draft --title 'Fix' --body 'Prepared by the weekly review'",
      "gh pr create -d -t Fix -b body",
      "gh pr create --draft=true --fill",
      "gh -R acme/web pr create --draft --fill",
      "gh api \"repos/$repo/pulls\"",
      "gh api graphql -F query=@- <<'EOF'\nquery { search(query: \"created:<2026-01-01\") { issueCount } }\nEOF",
      "gh pr edit 12 --body-file body.md",
      "gh pr view --json url",
      "gh pr checks 12",
      "gh api repos/acme/web/pulls/12",
      "glab mr create --draft --title Fix",
      "cargo test && bun test",
    ]) {
      expect(unattendedRefusal(command, PROTECTED)).toBeUndefined();
    }
  });

  test("refuses merging, readying, closing, pushing to a base branch and other forge writes", () => {
    for (const command of [
      "gh pr merge 12 --squash",
      "gh pr ready 12",
      "gh pr close 12",
      "gh pr create --title Fix --body body",
      "gh pr edit 12 --add-reviewer octocat",
      "gh pr comment 12 --body hi",
      "gh pr review 12 --approve",
      "gh issue create --title x",
      "gh api -X POST repos/acme/web/issues -f title=x",
      "gh release create v1",
      "glab mr merge 3",
      "glab mr create --title Fix",
      "glab mr update 3 --ready",
      "git push origin main",
      "git push origin HEAD:main",
      "git push origin +HEAD:refs/heads/master",
      "git push origin :justincuzin/old",
      "git push --delete origin feature",
      "git push --all origin",
      "git push --mirror",
      "git -C web push origin HEAD:release",
      "git push --repo origin main",
      "git push --repo=origin HEAD:master",
      "git push -o merge_request.create -o merge_request.merge_when_pipeline_succeeds origin HEAD",
      "git push --push-option=merge_request.create origin HEAD",
      "chauffeur merge my-other-workspace",
      "gh pr create --draft=false --title Fix",
      "git push origin 'refs/heads/*:refs/heads/*'",
      "git push origin +HEAD:refs/heads/ma?n",
      "git push origin HEAD:heads/main",
      "git send-pack git@github.com:acme/web HEAD:refs/heads/main",
      "git -c alias.p=push p origin HEAD:main",
      "git config alias.p push && git p origin HEAD:main",
      "git config --global set alias.p push",
      "git config push.default upstream && git config branch.fix.merge refs/heads/main && git push",
      "git -c remote.origin.push=HEAD:main push",
      "gh api graphql -F query=@merge.graphql",
      "gh api graphql --input merge.json",
      "cat merge.json | gh api graphql --input -",
      "gh api graphql -F query=@- < merge.graphql",
      "gh co 12",
      "gh ship 12",
      "gh -R acme/web pr merge 12",
      "gh api -X POST \"repos/$repo/pulls\"",
      "gh api $call",
      "cd web && gh pr merge 12",
      "sh -c 'gh pr merge 12'",
      "curl -X POST https://api.github.com/repos/acme/web/merges -H \"Authorization: token $GH_TOKEN\"",
    ]) {
      expect(unattendedRefusal(command, PROTECTED)).toBe(UNATTENDED_DENIAL);
    }
  });

  test("refuses MCP tools that are not Chauffeur's", () => {
    expect(unattendedToolRefusal("mcp__claude_ai_Linear__save_issue")).toBe(UNATTENDED_TOOL_DENIAL);
    expect(unattendedToolRefusal("mcp__slack__send_message")).toBe(UNATTENDED_TOOL_DENIAL);
    expect(unattendedToolRefusal("mcp__chauffeur__delegate")).toBeUndefined();
    expect(unattendedToolRefusal("Bash")).toBeUndefined();
  });

  test("lets MCP tools their server marks read-only read other systems", () => {
    expect(unattendedToolRefusal("mcp__claude_ai_Slack__slack_read_thread", true)).toBeUndefined();
    expect(unattendedToolRefusal("mcp__claude_ai_Slack__slack_send_message", false)).toBe(UNATTENDED_TOOL_DENIAL);
  });

  test("reaches Claude's hooks, Codex's hook and Vibe's permissions only when the chat is unattended", async () => {
    const host = { createWorktree: async () => "", removeWorktree: async () => {}, log: { warn: () => {} } } as never;
    const ask = async (hooks: ReturnType<typeof buildHooks>, tool: string, input: unknown) => {
      for (const matcher of hooks.PreToolUse ?? []) {
        if (matcher.matcher && matcher.matcher !== tool) continue;
        for (const hook of matcher.hooks) {
          const out = await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: "/w" } as never, undefined, {
            signal: new AbortController().signal,
          });
          const reason = (out as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason;
          if (reason) return reason;
        }
      }
      return undefined;
    };
    const guarded = buildHooks(host, undefined, undefined, undefined, undefined, PROTECTED);
    expect(await ask(guarded, "Bash", { command: "gh pr merge 1" })).toBe(UNATTENDED_DENIAL);
    expect(await ask(guarded, "mcp__linear__save_issue", {})).toBe(UNATTENDED_TOOL_DENIAL);
    const asked: string[] = [];
    const readOnly = async (tool: string) => {
      asked.push(tool);
      return tool === "mcp__slack__slack_read_thread";
    };
    const reading = buildHooks(host, undefined, undefined, undefined, undefined, PROTECTED, readOnly);
    expect(await ask(reading, "mcp__slack__slack_read_thread", {})).toBeUndefined();
    expect(await ask(reading, "mcp__slack__slack_send_message", {})).toBe(UNATTENDED_TOOL_DENIAL);
    // Chauffeur's own tools and built-in ones are not looked up.
    expect(await ask(reading, "mcp__chauffeur__delegate", {})).toBeUndefined();
    expect(await ask(reading, "Read", {})).toBeUndefined();
    expect(asked).toEqual(["mcp__slack__slack_read_thread", "mcp__slack__slack_send_message"]);
    const plain = buildHooks(host);
    expect(await ask(plain, "Bash", { command: "gh pr merge 1" })).toBeUndefined();

    const setup = { clones: [], unattended: PROTECTED };
    expect(hookSetup(hookCommandLine(setup).split(" ").slice(-2))).toEqual(setup);
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" }, cwd: "/w" });
    expect(preToolUseAnswer(payload, setup)).toContain("prepares a review's fix");
    expect(preToolUseAnswer(payload, { clones: [] })).toBeUndefined();

    const context = { mode: "bypass_permissions" as const, readOnly: false, designDir: undefined, cwd: "/w", roots: ["/w"], clones: [] };
    const tool = { name: "bash", kind: "execute", title: "gh pr merge 1", command: "gh pr merge 1", paths: [] } as never;
    expect(decide(tool, { ...context, unattended: PROTECTED })).toEqual({ type: "deny", reason: UNATTENDED_DENIAL });
    expect(decide(tool, context)).toEqual({ type: "allow" });

    const start = { chat_id: "c", workspace_id: "w", agent: "claude", cwd: "/w", permission_mode: "auto" };
    expect(parseStartParams({ ...start, unattended: { protected_branches: PROTECTED } }).unattended).toEqual({ protected_branches: PROTECTED });
    expect(parseStartParams(start).unattended).toBeUndefined();
  });
});
