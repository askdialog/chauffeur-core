import { describe, expect, test } from "bun:test";
import { resolveCodexExecutable } from "../src/agents/codex/executable.ts";
import { hookCommandLine, hookSetup, preToolUseAnswer } from "../src/agents/codex/hook.ts";
import { appServerArgs, daemonSocket, explorationNetworkConfig, SANDBOX_NOTE, sandboxNetworkOpen, sandboxPolicy, threadConfig } from "../src/agents/codex/options.ts";
import { ErrorCode } from "../src/protocol.ts";

const payload = (command: unknown) =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/w", permission_mode: "bypassPermissions" });

describe("the Codex PreToolUse hook", () => {
  test("denies git worktree add with the Chauffeur command to use", () => {
    const answer = preToolUseAnswer(payload("cd alpha && git -C . worktree add ../x -b y"));
    expect(JSON.parse(answer as string)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("chauffeur worktree add --repo <repo> [--name <name>]"),
      },
    });
  });

  test("denies chauffeur add-repo, naming the add_repo tool", () => {
    const answer = JSON.parse(preToolUseAnswer(payload("chauffeur add-repo w analytics")) as string);
    expect(answer.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("add_repo tool");
  });

  test("lets every other command run", () => {
    expect(preToolUseAnswer(payload("git worktree list"))).toBeUndefined();
    expect(preToolUseAnswer(payload("chauffeur worktree add --repo alpha"))).toBeUndefined();
    expect(preToolUseAnswer(payload(undefined))).toBeUndefined();
    expect(preToolUseAnswer("not json")).toBeUndefined();
  });

  test("in an exploration, also denies git and GitHub writes", () => {
    expect(preToolUseAnswer(payload("git push origin HEAD"))).toBeUndefined();
    expect(preToolUseAnswer(payload("git push origin HEAD"), { guard: "read-only", clones: [] })).toContain("exploration, read-only");
    expect(preToolUseAnswer(payload(["bash", "-lc", "gh pr create --fill"]), { guard: "read-only", clones: [] })).toBeDefined();
    expect(preToolUseAnswer(payload("git log -5"), { guard: "read-only", clones: [] })).toBeUndefined();
    expect(hookCommandLine({ guard: "read-only", clones: [] })).toEndWith(" codex-hook pre-tool-use read-only");
  });

  test("in a design chat, denies git and GitHub writes with the design chat's reason", () => {
    const answer = JSON.parse(preToolUseAnswer(payload("git commit -am wip"), { guard: "design", clones: [] }) as string);
    expect(answer.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("design chat");
    expect(preToolUseAnswer(payload(["bash", "-lc", "gh pr create --fill"]), { guard: "design", clones: [] })).toBeDefined();
    expect(preToolUseAnswer(payload("git log -5"), { guard: "design", clones: [] })).toBeUndefined();
    expect(hookCommandLine({ guard: "design", clones: [] })).toEndWith(" codex-hook pre-tool-use design");
  });

  test("refuses a command writing into a source clone, naming the worktree (the hook reads no mode)", () => {
    const clones = [{ clone: "/code/web", worktree: "/w/web" }];
    const answer = JSON.parse(preToolUseAnswer(payload("echo x > /code/web/notes.md"), { clones }) as string);
    expect(answer.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("/code/web");
    expect(preToolUseAnswer(payload(["bash", "-lc", "cd /code/web && git commit -am x"]), { clones })).toBeDefined();
    expect(preToolUseAnswer(payload("cat /code/web/README.md"), { clones })).toBeUndefined();
    expect(preToolUseAnswer(payload("echo x > /w/web/notes.md"), { clones })).toBeUndefined();
    // Without the clones given, as before.
    expect(preToolUseAnswer(payload("echo x > /code/web/notes.md"))).toBeUndefined();
  });

  test("its command line carries the guard, the clones and the board, read back as they were", () => {
    const setup = { guard: "read-only" as const, clones: [{ clone: "/code/it's web", worktree: "/w/web" }], board: "/w/.chauffeur/board.json" };
    const words = hookCommandLine(setup).split(" ");
    const args = words.slice(words.indexOf("pre-tool-use") + 1);
    expect(hookSetup(args)).toEqual(setup);
    expect(hookSetup([])).toEqual({ clones: [] });
    expect(hookSetup(["--clones", Buffer.from("[1]").toString("base64")])).toBe("unreadable --clones");
    expect(hookSetup(["--clones"])).toBe("unreadable --clones");
    expect(hookSetup(["--bogus"])).toBe("unknown hook argument: --bogus");
    expect(hookSetup(["--board", "/w/.chauffeur/board.json"])).toEqual({ clones: [], board: "/w/.chauffeur/board.json" });
    expect(hookSetup(["--board"])).toBe("unreadable --board");
    expect(hookSetup(["--board", "board.json"])).toBe("unreadable --board");
  });

  test("refuses an apply_patch of the workspace's board, naming update_board, and lets other patches through", () => {
    // The payload Codex sends for a file edit: `tool_name` stays `apply_patch` whatever the matcher
    // said, the patch's text in `tool_input.command` (developers.openai.com/codex/hooks).
    const patch = (hunk: string) => ["*** Begin Patch", hunk, "*** End Patch", ""].join("\n");
    const edit = (hunk: string, cwd = "/w") =>
      JSON.stringify({
        session_id: "s",
        turn_id: "t",
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        tool_use_id: "call_1",
        tool_input: { command: patch(hunk) },
        cwd,
        permission_mode: "default",
      });
    const setup = { clones: [], board: "/w/.chauffeur/board.json" };
    const answer = JSON.parse(preToolUseAnswer(edit("*** Update File: .chauffeur/board.json\n@@\n-{}\n+{ }"), setup) as string);
    expect(answer).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("change it with the update_board tool"),
      },
    });
    expect(preToolUseAnswer(edit("*** Update File: web/a.ts\n@@\n-a\n+b"), setup)).toBeUndefined();
    // Paths relative to the workspace when Codex gives no folder.
    const noCwd = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch("*** Delete File: .chauffeur/board.json") } });
    expect(preToolUseAnswer(noCwd, setup)).toBeDefined();
    // Without the board given (a design chat), no patch is refused.
    expect(preToolUseAnswer(edit("*** Update File: .chauffeur/board.json\n@@\n-{}\n+{ }"))).toBeUndefined();
    // A patch is no shell command: the command guards never read its text.
    const clones = [{ clone: "/code/web", worktree: "/w/web" }];
    const quoting = edit("*** Add File: notes.md\n+git worktree add ../x\n+echo x > /code/web/a");
    expect(preToolUseAnswer(quoting, { ...setup, clones, guard: "read-only" })).toBeUndefined();
    expect(preToolUseAnswer(quoting, { clones, guard: "read-only" })).toBeUndefined();
    // A shell command carrying a patch, which Codex applies itself, from the folder it goes to first.
    const heredoc = (cd: string) => `${cd}apply_patch <<'EOF'\n${patch("*** Update File: .chauffeur/board.json\n@@\n-{}\n+{ }")}EOF\n`;
    for (const [cd, cwd] of [
      ["", "/w"],
      ["cd /w && ", "/elsewhere"],
      ["cd '..' && ", "/w/web"],
      ["cd /w; ", "/elsewhere"],
      ["(cd /tmp && cd /w) && ", "/elsewhere"],
      ["pushd /w >/dev/null; ", "/elsewhere"],
      ["cd /tmp && cd ../w && ", "/elsewhere/x"],
      ["(cd /tmp) && cd w && ", "/"],
    ] as const) {
      const shell = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: heredoc(cd) }, cwd });
      expect(preToolUseAnswer(shell, setup)).toContain("update_board");
    }
    expect(preToolUseAnswer(payload(["bash", "-lc", heredoc("")]), setup)).toContain("update_board");
    expect(preToolUseAnswer(payload(`apply_patch <<'EOF'\n${patch("*** Update File: web/a.ts\n@@\n-a\n+b")}EOF\n`), setup)).toBeUndefined();
    // Only a command carrying a whole patch: one that only quotes a header runs.
    expect(preToolUseAnswer(payload("cat > notes.md <<'EOF'\n*** Update File: .chauffeur/board.json\nEOF\n"), setup)).toBeUndefined();
    // Any other shell command writing the board is not checked (docs/adr/workspace-board.md).
    expect(preToolUseAnswer(payload("echo {} > .chauffeur/board.json"), setup)).toBeUndefined();
  });

  test("reads argv-style commands too", () => {
    expect(preToolUseAnswer(payload(["bash", "-lc", "git worktree add ../x"]))).toBeDefined();
    expect(preToolUseAnswer(payload(["git", "worktree", "add", "../x"]))).toBeDefined();
    expect(preToolUseAnswer(payload(["git", "worktree", "prune"]))).toBeUndefined();
  });

  test("is registered on Bash and apply_patch with a quoted command line", () => {
    const line = hookCommandLine();
    expect(line).toEndWith(" codex-hook pre-tool-use");
    expect(line.startsWith(process.execPath) || line.startsWith(`'${process.execPath}'`)).toBe(true);
    const [flag, value] = appServerArgs({ guard: `'/Apps/My "Sidecar"/bin' codex-hook pre-tool-use` });
    expect(flag).toBe("-c");
    expect(value).toBe(`hooks.PreToolUse=[{matcher="^(Bash|apply_patch)$", hooks=[{type="command", command="'/Apps/My \\"Sidecar\\"/bin' codex-hook pre-tool-use"}]}]`);
    expect(appServerArgs({})).toEqual([]);
    // Every MCP call would start it: only a routine's run has a guard on them.
    expect(appServerArgs({ guard: "hook" }, true)).toEqual(["-c", `hooks.PreToolUse=[{matcher="^(Bash|apply_patch|mcp__.*)$", hooks=[{type="command", command="hook"}]}]`]);
  });
});

describe("Codex settings", () => {
  test("sandbox policies of the permission modes", () => {
    expect(sandboxPolicy("bypass_permissions", ["/w"])).toEqual({ type: "dangerFullAccess" });
    expect(sandboxPolicy("plan", ["/w"])).toEqual({ type: "readOnly", networkAccess: false });
    expect(sandboxPolicy("default", ["/w", "/x"])).toEqual({
      type: "workspaceWrite",
      writableRoots: ["/w", "/x"],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
  });

  test("the daemon's socket is for a chat given the CLI, never an exploration's", () => {
    expect(daemonSocket({ CHAUFFEUR_HOME: "/home/me/.chauffeur" }, false, "darwin")).toBe("/home/me/.chauffeur/chauffeurd.sock");
    // An exploration's agent gets no CHAUFFEUR_HOME; read-only, it gets no socket whatever its environment.
    expect(daemonSocket({ CHAUFFEUR_WORKSPACE_ID: "ws-1" }, false, "darwin")).toBeUndefined();
    expect(daemonSocket({ CHAUFFEUR_HOME: "/home/me/.chauffeur" }, true, "darwin")).toBeUndefined();
    expect(daemonSocket(undefined, false, "darwin")).toBeUndefined();
    // Codex's Linux sandbox allows every Unix socket or none.
    expect(daemonSocket({ CHAUFFEUR_HOME: "/home/me/.chauffeur" }, false, "linux")).toBeUndefined();
  });

  test("allows only the daemon's socket, through Codex's network proxy", () => {
    expect(threadConfig(["/w/alpha"], undefined, false, "/h/chauffeurd.sock")).toEqual({
      "sandbox_workspace_write.writable_roots": ["/w/alpha"],
      "features.network_proxy": { enabled: true, unix_sockets: { "/h/chauffeurd.sock": "allow" } },
      "sandbox_workspace_write.network_access": true,
    });
    expect(threadConfig([], undefined, false)).toEqual({});
    expect(SANDBOX_NOTE).toContain("a `chauffeur` command that says a sandbox blocked");
  });

  test("an exploration reads GitHub through the proxy, the same list as Claude's sandbox", () => {
    expect(explorationNetworkConfig()).toEqual({
      "features.network_proxy": {
        enabled: true,
        domains: { "github.com": "allow", "*.github.com": "allow", "*.githubusercontent.com": "allow" },
      },
      "sandbox_workspace_write.network_access": true,
    });
    // The GitLab's host joins the list on an installation set to GitLab.
    expect(explorationNetworkConfig("gitlab.example.com")).toMatchObject({
      "features.network_proxy": { domains: { "gitlab.example.com": "allow", "github.com": "allow" } },
    });
    // No socket: an exploration has no `chauffeur` CLI.
    expect(Object.keys(explorationNetworkConfig()["features.network_proxy"] as object)).not.toContain("unix_sockets");
    // The exploration's thread config carries it, and no writable root.
    expect(threadConfig(["/w/alpha"], undefined, true, undefined, "gitlab.example.com")).toEqual(explorationNetworkConfig("gitlab.example.com"));
  });

  test("tells a config that already opens the sandbox's network", () => {
    expect(sandboxNetworkOpen({ sandbox_workspace_write: { network_access: true } })).toBe(true);
    expect(sandboxNetworkOpen({ sandbox_workspace_write: { network_access: false } })).toBe(false);
    expect(sandboxNetworkOpen({ sandbox_workspace_write: {} })).toBe(false);
    expect(sandboxNetworkOpen({})).toBe(false);
    expect(sandboxNetworkOpen(null)).toBe(false);
  });

  test("resolves codex from CHAUFFEUR_CODEX_PATH, else from the agent's PATH", () => {
    const lookup = (found: string | null, existing: string[] = []) => ({
      which: (_: string, options: { PATH: string }) => (options.PATH.includes("/opt/bin") ? found : null),
      exists: (path: string) => existing.includes(path),
    });
    expect(resolveCodexExecutable({ CHAUFFEUR_CODEX_PATH: "/pinned/codex", PATH: "/opt/bin" }, lookup("/opt/bin/codex", ["/pinned/codex"]))).toBe("/pinned/codex");
    expect(() => resolveCodexExecutable({ CHAUFFEUR_CODEX_PATH: "/missing" }, lookup(null))).toThrow(expect.objectContaining({ code: ErrorCode.UNAVAILABLE }));
    expect(resolveCodexExecutable({ PATH: "/usr/bin:/opt/bin" }, lookup("/opt/bin/codex"))).toBe("/opt/bin/codex");
    expect(() => resolveCodexExecutable({ PATH: "/usr/bin" }, lookup("/opt/bin/codex"))).toThrow("codex is not installed");
  });
});
