import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { automationRefusal, automationToolRefusal, type ChangedFile, COMMIT_FIRST_DENIAL, FILE_QUERY_DENIAL, goesAlone, MERGE_DENIAL, PROPOSE_DENIAL } from "../src/guard/automation-guard.ts";
import { hookCommandLine, hookSetup, preToolUseAnswer } from "../src/agents/codex/hook.ts";
import { buildHooks } from "../src/agents/claude/hooks.ts";
import { decide } from "../src/agents/acp/permissions.ts";
import { parseStartParams } from "../src/dispatch.ts";

const dir = mkdtempSync(join(tmpdir(), "automation-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const guard = { protected_branches: ["main", "master", "release"], trees: [{ path: join(dir, "web"), base: "origin/main" }], lifted_by: [join(dir, "chat.lifted"), join(dir, "run.lifted")] };
const code = (): ChangedFile[] => [{ path: "src/price.ts", removed: 1 }];
const refusal = (command: string, changes = code) => automationRefusal(command, guard, changes);

describe("the guard of a routine's run", () => {
  test("lets it work, read, and talk about pull requests", () => {
    for (const command of [
      "git add -A && git commit -m 'fix(cart): count discounts'",
      "git rebase origin/main",
      "git push --dry-run",
      "gh pr view 12 --json url",
      "gh pr comment 12 --body 'Still failing'",
      "gh pr list --search 'is:open'",
      "gh issue create --title 'Flaky test'",
      "gh api repos/acme/web/pulls/12",
      "gh api \"repos/$repo/pulls\"",
      "gh api -X POST repos/acme/web/issues -f title=x",
      "gh api -X POST repos/acme/web/pulls/12/comments -f body='see /merges and /git/refs'",
      "gh api repos/acme/web/pulls/12/reviews -f event=COMMENT",
      "gh api graphql -f query='mutation { addPullRequestReviewComment(input: {}) { clientMutationId } }'",
      "gh api graphql -F query=@- <<'EOF'\nmutation { addComment(input: {}) { clientMutationId } }\nEOF",
      "glab mr note 3 -m hi",
      "glab api -X POST projects/1/merge_requests/3/notes -f body=x",
      "chauffeur worktree add --repo web",
      "gh run rerun 12 --failed",
      "gh release view v1",
      "gh workflow list",
      "gh repo clone acme/api",
      "gh auth token",
      "$PYTHON manage.py release create",
      "git -c push.autoSetupRemote=true status",
      "bun test && cargo test",
      "echo 'git push' > notes.txt",
      "node -e 'const rows = []; rows.push(\"https://github.com/acme/web\")'",
      "node -e 'execSync(\"git log\").split(\"x\").forEach((l) => rows.push(l))'",
      "curl -H 'Authorization: Bearer x' https://api.github.com/repos/acme/web/pulls",
      "curl -X POST https://api.github.com/repos/acme/web/issues/12/comments -d '{\"body\":\"see /merges\"}'",
    ]) {
      expect([command, refusal(command)]).toEqual([command, undefined]);
    }
  });

  test("keeps a change to the code until the user's yes", () => {
    for (const command of [
      "git push",
      "git push -u origin HEAD",
      "git commit -am x && git push origin fix/price",
      "cd web && git -C . push",
      "bash -c 'git push origin HEAD'",
      "gh pr create --draft --fill",
      "gh -R acme/web pr create --fill",
      "gh pr ready 12",
      "gh pr reopen 12",
      "gh api -X POST repos/acme/web/pulls -f title=x -f head=fix -f base=main",
      "gh api -X PUT repos/acme/web/contents/a.ts -f message=x",
      "gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'",
      "glab api -X POST projects/1/merge_requests -f source_branch=fix",
      "glab mr create --fill",
      "chauffeur pr w",
      "echo HEAD | xargs git push origin",
      "python3 -c 'import subprocess; subprocess.run([\"git\", \"-C\", \"web\", \"push\"])'",
      "curl -X POST https://api.github.com/repos/acme/web/pulls -d @pr.json",
      "curl -K request.conf https://api.github.com/repos/acme/web",
    ]) {
      expect([command, refusal(command)]).toEqual([command, PROPOSE_DENIAL]);
    }
  });

  test("has a GraphQL query written where it can be read, not in a file", () => {
    for (const command of [
      "gh api graphql -F query=@reviews.graphql -f owner=acme",
      "gh api graphql -Fquery=@open.graphql",
      "gh api graphql --field query=@open.graphql",
      "gh api graphql --field=query=@open.graphql",
      "cd web && gh api graphql --input open.json",
      "glab api graphql --input=open.json",
      "cat open.json | gh api graphql --input -",
      "gh api graphql -F query=@- < open.graphql",
    ]) {
      expect([command, refusal(command, () => [{ path: "README.md", removed: 0 }])]).toEqual([command, FILE_QUERY_DENIAL]);
    }
    expect(refusal("gh api graphql -F query=@q.graphql && gh pr merge 12")).toBe(MERGE_DENIAL);
    for (const command of ["gh api graphql -f query='query { viewer { login } }' --input -", "gh api graphql -f query='{ search(query: \"created:<2026-01-01\") { issueCount } }'", "gh api repos/acme/web/issues --input issue.json", "gh issue create --body 'query=@x'"]) {
      expect([command, refusal(command)]).toEqual([command, undefined]);
    }
  });

  test("leaves merges and base branches to the user, whatever the change", () => {
    const docs = () => [{ path: "README.md", removed: 0 }];
    const graphql = "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'";
    const hidden = ["g=gh; $g pr merge 12", "g=git; $g push origin HEAD:main", "gh alias set m 'pr merge' && gh m 12", "gh m 12", "git -c alias.p=push p origin HEAD", "git push origin HEAD:heads/main"];
    const others = ["gh workflow run deploy.yml", "gh release create v1", "gh extension exec ship", "gh secret set KEY", "gh repo delete acme/web", "glab ci run", "glab release create v1"];
    const api = ["gh api -X PUT repos/acme/web/pulls/12/merge", "gh api -X POST repos/acme/web/merges -f base=main", "glab api -X PUT projects/1/merge_requests/3/merge", "curl -X PUT https://api.github.com/repos/acme/web/pulls/12/merge", "curl -sXPUT https://api.github.com/repos/acme/web/pulls/12/merge", graphql];
    for (const command of ["gh pr merge 12 --squash", "glab mr merge 3", "chauffeur merge w", "git push origin main", "git push origin HEAD:release", "git push --all", "git send-pack origin main", "git send-pack --force origin HEAD:refs/heads/main", ...hidden, ...others, ...api]) {
      expect([command, refusal(command, docs)]).toEqual([command, MERGE_DENIAL]);
    }
  });

  test("lets documentation, translated texts and new tests go out alone", () => {
    const alone = (path: string, removed: number | null = 0) => goesAlone({ path, removed });
    for (const path of ["README.md", "docs/guide/start.mdx", "docs/shots/home.png", "locales/fr/common.json", "app/i18n/en.yml", "po/fr.po", "tests/test_price.py", "src/price.test.ts", "app/__snapshots__/a.snap"]) {
      expect([path, alone(path)]).toEqual([path, true]);
    }
    // Rewritten, documentation is still documentation; a test that loses lines may check less.
    expect(alone("README.md", 40)).toBe(true);
    expect(alone("src/price.test.ts", 3)).toBe(false);
    for (const path of ["src/price.ts", "package.json", "requirements.txt", "src/messages.json", ".github/workflows/ci.yml"]) expect([path, alone(path)]).toEqual([path, false]);
    // What tells agents how to work is asked for.
    for (const path of ["CLAUDE.md", "web/AGENTS.md", ".claude/skills/release/SKILL.md", ".github/pull_request_template.md"]) expect([path, alone(path)]).toEqual([path, false]);
    expect(refusal("git push", () => [{ path: "README.md", removed: 2 }, { path: "src/price.ts", removed: 0 }])).toBe(PROPOSE_DENIAL);
    // Unreadable is not harmless, nor is a push whose change is in none of the run's worktrees.
    for (const changes of [() => undefined, () => []]) expect(automationRefusal("git push", guard, changes)).toBe(PROPOSE_DENIAL);
    expect(automationRefusal("git push", { ...guard, trees: [] }, code)).toBe(PROPOSE_DENIAL);
    // Nor is a push whose commits are made by the same command: they are not there to be read.
    const docs = () => [{ path: "README.md", removed: 0 }];
    expect(refusal("git commit -qam 'fix' && git push", docs)).toBe(COMMIT_FIRST_DENIAL);
    expect(refusal("git commit -qam 'docs' && git push", () => [])).toBe(COMMIT_FIRST_DENIAL);
    expect(refusal("git push && git commit -qam 'fix' && git push", docs)).toBe(COMMIT_FIRST_DENIAL);
    expect(refusal("git push && git checkout main", docs)).toBeUndefined();
  });

  test("is lifted by any of the daemon's files", () => {
    for (const file of guard.lifted_by) {
      writeFileSync(file, "");
      try {
        for (const command of ["git push", "gh pr create --fill", "gh pr merge 12"]) expect(refusal(command)).toBeUndefined();
        expect(automationToolRefusal("mcp__github__create_pull_request", guard)).toBeUndefined();
      } finally {
        rmSync(file);
      }
      expect(refusal("git push")).toBe(PROPOSE_DENIAL);
    }
  });

  test("keeps the tools that open or merge a pull request too", () => {
    for (const tool of ["mcp__github__create_pull_request", "mcp__github__push_files", "mcp__github__create_or_update_file", "mcp__gitlab__create_merge_request"]) {
      expect([tool, automationToolRefusal(tool, guard)]).toEqual([tool, PROPOSE_DENIAL]);
    }
    // On a forge's own server, what neither reads nor talks sends something out, whatever its name.
    for (const tool of ["mcp__github__commit_files", "mcp__github__create_branch", "mcp__gitlab__accept_merge_request", "mcp__claude_ai_GitHub__delete_file"]) {
      expect([tool, automationToolRefusal(tool, guard)]).toEqual([tool, PROPOSE_DENIAL]);
    }
    for (const tool of ["mcp__gh__pulls_merge", "mcp__github__run_workflow", "mcp__github__actions_run_trigger", "mcp__github-work__create_release"]) expect([tool, automationToolRefusal(tool, guard)]).toEqual([tool, MERGE_DENIAL]);
    for (const tool of ["mcp__github__merge_pull_request", "mcp__claude_ai_Linear__MergePullRequest", "mcp__claude_ai_Linear__EnablePullRequestAutoMerge"]) {
      expect([tool, automationToolRefusal(tool, guard) !== undefined]).toEqual([tool, true]);
    }
    for (const tool of ["Bash", "mcp__chauffeur__propose_change", "mcp__slack__send_message", "mcp__linear__create_issue", "mcp__github__get_pull_request", "mcp__github__create_pull_request_review", "mcp__github__list_commits", "mcp__github__create_issue", "mcp__github__add_labels", "mcp__github__rerun_failed_jobs", "mcp__github__pull_request_read", "mcp__github__actions_list", "mcp__github__issue_write", "mcp__digits__create_branch", "mcp__acme_git_metrics__record_build", "mcp__linear__CreateRelease", "mcp__linear__PostPullRequestComment",
      // The plural reads: Codex and Vibe do not say which tools their servers mark read-only.
      "mcp__forge__open_pull_requests", "mcp__github__open_pull_requests", "mcp__gitlab__list_open_merge_requests", "mcp__gitlab__list_merge_requests", "mcp__linear__ListMergedPullRequests"]) {
      expect([tool, automationToolRefusal(tool, guard)]).toEqual([tool, undefined]);
    }
    expect(automationToolRefusal("mcp__github__create_pull_request", guard, true)).toBeUndefined();
  });
});

describe("a run in a real repository", () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: join(dir, "web"), stdio: "pipe" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, "web", path)), { recursive: true });
    writeFileSync(join(dir, "web", path), text);
    git("add", "-A");
    git("commit", "-q", "-m", path);
  };
  beforeAll(() => {
    mkdirSync(join(dir, "web"));
    git("init", "-q", "-b", "main");
    write("src/price.ts", "one\ntwo\n");
    write("src/price.test.ts", "one\n");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "-b", "routine");
  });

  test("sends out what its commits say is harmless, and nothing once they touch the code", () => {
    expect(automationRefusal("git push", guard)).toBe(PROPOSE_DENIAL);
    write("docs/prix en été.md", "# Prix\n");
    write("src/price.test.ts", "one\ntwo\n");
    expect(automationRefusal("git push -u origin HEAD && gh pr create --fill", guard)).toBeUndefined();
    write("src/price.ts", "one\nthree\n");
    expect(automationRefusal("git push -u origin HEAD", guard)).toBe(PROPOSE_DENIAL);
    // Without the base it left, nobody can tell.
    expect(automationRefusal("git push", { ...guard, trees: [{ path: join(dir, "web"), base: "origin/gone" }] })).toBe(PROPOSE_DENIAL);
  });

  test("reaches Claude's hooks, Codex's hook and Vibe's permissions, only in a run", async () => {
    const host = { createWorktree: async () => "", removeWorktree: async () => {}, log: { warn: () => {} } } as never;
    const ask = async (hooks: ReturnType<typeof buildHooks>, tool: string, input: unknown) => {
      for (const matcher of hooks.PreToolUse ?? []) {
        if (matcher.matcher && matcher.matcher !== tool) continue;
        for (const hook of matcher.hooks) {
          const out = await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: "/w" } as never, undefined, { signal: new AbortController().signal });
          const reason = (out as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason;
          if (reason) return reason;
        }
      }
      return undefined;
    };
    const readOnly = async (tool: string) => tool === "mcp__forge__find_open_pull_request";
    const run = buildHooks(host, undefined, undefined, undefined, undefined, undefined, readOnly, guard);
    expect(await ask(run, "Bash", { command: "gh pr create --fill" })).toBe(PROPOSE_DENIAL);
    expect(await ask(run, "mcp__github__create_pull_request", {})).toBe(PROPOSE_DENIAL);
    expect(await ask(run, "mcp__forge__find_open_pull_request", {})).toBeUndefined();
    expect(await ask(run, "Bash", { command: "git status" })).toBeUndefined();
    expect(await ask(buildHooks(host), "Bash", { command: "gh pr create --fill" })).toBeUndefined();

    const setup = { clones: [], automation: guard };
    expect(hookSetup(hookCommandLine(setup).split(" ").slice(-2))).toEqual(setup);
    expect(hookSetup(["--automation", Buffer.from("{}").toString("base64")])).toBe("unreadable --automation");
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: join(dir, "web") });
    expect(preToolUseAnswer(payload, setup)).toContain("propose_change");
    expect(preToolUseAnswer(payload, { clones: [] })).toBeUndefined();
    // An MCP tool is told by its name: a `command` of its own is none of the shell's.
    const tool = (name: string) => JSON.stringify({ tool_name: name, tool_input: { command: "git push" }, cwd: join(dir, "web") });
    expect(preToolUseAnswer(tool("mcp__github__create_pull_request"), setup)).toContain("propose_change");
    expect(preToolUseAnswer(tool("mcp__github__merge_pull_request"), setup)).toContain("merging a pull request");
    expect(preToolUseAnswer(tool("mcp__linear__save_issue"), setup)).toBeUndefined();

    const context = { mode: "bypass_permissions" as const, readOnly: false, designDir: undefined, cwd: "/w", roots: ["/w"], clones: [] };
    const push = { name: "bash", kind: "execute", title: "git push", command: "git push", paths: [] } as never;
    expect(decide(push, { ...context, automation: guard })).toEqual({ type: "deny", reason: PROPOSE_DENIAL });
    expect(decide(push, context)).toEqual({ type: "allow" });

    const start = { chat_id: "c", workspace_id: "w", agent: "claude", cwd: "/w", permission_mode: "auto" };
    expect(parseStartParams({ ...start, automation: guard }).automation).toEqual(guard);
    expect(parseStartParams(start).automation).toBeUndefined();
    // A run whose guard cannot be read does not start, rather than run without one.
    expect(() => parseStartParams({ ...start, automation: { trees: [] } })).toThrow("automation");
  });
});
