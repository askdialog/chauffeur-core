import { describe, expect, test } from "bun:test";
import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { AlwaysAllowed, alwaysAllow, parseRule, ruleCovers, ruleText } from "../src/agents/claude/always.ts";
import { permissionResult } from "../src/agents/claude/requests.ts";

// What Claude Code sent in default mode (see the PR): an MCP tool, and a Bash command in the folder.
const MCP_SUGGESTION: PermissionUpdate[] = [
  { type: "addRules", rules: [{ toolName: "mcp__notes__write_note" }], behavior: "allow", destination: "localSettings" },
];
const BASH_SUGGESTIONS: PermissionUpdate[] = [
  { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch a.txt" }], behavior: "allow", destination: "localSettings" },
  { type: "addDirectories", directories: ["/tmp/w"], destination: "session" },
  { type: "setMode", mode: "acceptEdits", destination: "session" },
];

// What Claude Code sent in default mode for `mkdir -p /tmp/out/x`, a command writing outside the
// working directories: no rule, a folder and a mode.
const OUTSIDE_SUGGESTIONS: PermissionUpdate[] = [
  { type: "addDirectories", directories: ["/tmp/out"], destination: "session" },
  { type: "setMode", mode: "acceptEdits", destination: "session" },
];

describe("alwaysAllow", () => {
  test("keeps Claude's allow rules as they are", () => {
    expect(alwaysAllow("mcp__notes__write_note", {}, MCP_SUGGESTION)).toEqual({
      rules: [{ toolName: "mcp__notes__write_note" }],
      updatedPermissions: MCP_SUGGESTION,
      offered: [{ rule: "mcp__notes__write_note", reach: "tool", of: "write_note (notes)", kept_in: "workspace" }],
    });
    expect(alwaysAllow("Bash", { command: "touch a.txt" }, BASH_SUGGESTIONS)).toEqual({
      rules: [{ toolName: "Bash", ruleContent: "touch a.txt" }],
      updatedPermissions: BASH_SUGGESTIONS.slice(0, 1),
      offered: [{ rule: "Bash(touch a.txt)", reach: "command", of: "touch a.txt", kept_in: "workspace" }],
    });
  });

  // What Claude Code 2.1.354 suggests: a prefix ends with ` *`, and it reads a bare `*` as anything.
  test("says what each suggested rule lets through, and where it is kept", () => {
    const suggest = (destination: PermissionUpdate["destination"], ...rules: Array<{ toolName: string; ruleContent?: string }>): PermissionUpdate =>
      ({ type: "addRules", rules, behavior: "allow", destination });
    const bash = (ruleContent: string) => ({ toolName: "Bash", ruleContent });
    const told = (...suggestions: PermissionUpdate[]) => alwaysAllow("Bash", { command: "x" }, suggestions)?.offered;
    expect(told(suggest("localSettings", bash("pnpm test *"), bash("pnpm a *"), bash("pnpm a *")), suggest("session", { toolName: "Read", ruleContent: "//tmp/out/**" }))).toEqual([
      { rule: "Bash(pnpm test:*)", reach: "commands", of: "pnpm test", kept_in: "workspace" },
      { rule: "Bash(pnpm a:*)", reach: "commands", of: "pnpm a", kept_in: "workspace" },
      { rule: "Read(//tmp/out/**)", reach: "folder", of: "/tmp/out" },
    ]);
    // Suggested for two places, in either order: the widest.
    for (const twice of [["localSettings", "session"], ["session", "localSettings"]] as const) {
      expect(told(...twice.map((to) => suggest(to, bash("make"))))).toEqual([{ rule: "Bash(make)", reach: "command", of: "make", kept_in: "workspace" }]);
    }
    expect(told(suggest("session", bash("rm *.log"), bash("git * main"), bash("find . -name \\*.log"), bash("npm run:*")))?.map(({ reach, of }) => [reach, of])).toEqual([
      ["pattern", "rm *.log"],
      ["pattern", "git * main"],
      ["command", "find . -name \\*.log"],
      ["commands", "npm run"],
    ]);
    expect(told(suggest("userSettings", { toolName: "mcp__notes" }), suggest("projectSettings", { toolName: "Read", ruleContent: "//etc/hosts" }), suggest("session", { toolName: "WebFetch", ruleContent: "domain:x.com" }))).toEqual([
      { rule: "mcp__notes", reach: "server", of: "notes", kept_in: "everywhere" },
      { rule: "Read(//etc/hosts)", reach: "read", of: "/etc/hosts", kept_in: "workspace" },
      { rule: "WebFetch(domain:x.com)", reach: "other", of: "WebFetch(domain:x.com)" },
    ]);
  });

  test("never changes the chat's mode nor adds a working directory", () => {
    for (const suggestions of [BASH_SUGGESTIONS, OUTSIDE_SUGGESTIONS]) {
      const given = alwaysAllow("Bash", { command: "mkdir -p /tmp/out/x" }, suggestions);
      expect(given?.updatedPermissions.filter((u) => u.type === "setMode" || u.type === "addDirectories")).toEqual([]);
    }
    expect(alwaysAllow("Bash", { command: "mkdir -p /tmp/out/x" }, OUTSIDE_SUGGESTIONS)).toEqual({
      rules: [{ toolName: "Bash", ruleContent: "mkdir -p /tmp/out/x" }],
      updatedPermissions: [
        { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "mkdir -p /tmp/out/x" }], behavior: "allow", destination: "session" },
      ],
      offered: [{ rule: "Bash(mkdir -p /tmp/out/x)", reach: "command", of: "mkdir -p /tmp/out/x" }],
    });
  });

  test("keeps Claude's other suggestions (a read rule for a folder)", () => {
    const read: PermissionUpdate[] = [
      { type: "addRules", rules: [{ toolName: "Read", ruleContent: "//tmp/out/**" }], behavior: "allow", destination: "session" },
    ];
    expect(alwaysAllow("Bash", { command: "cat /tmp/out/a" }, read)).toMatchObject({ rules: [{ toolName: "Read", ruleContent: "//tmp/out/**" }], updatedPermissions: read });
  });

  test("builds a session rule for the tool when Claude suggests none (plan mode)", () => {
    for (const suggestions of [undefined, []]) {
      expect(alwaysAllow("mcp__claude_ai_Linear__save_issue", { id: "X-1" }, suggestions)).toEqual({
        rules: [{ toolName: "mcp__claude_ai_Linear__save_issue" }],
        updatedPermissions: [
          { type: "addRules", rules: [{ toolName: "mcp__claude_ai_Linear__save_issue" }], behavior: "allow", destination: "session" },
        ],
        offered: [{ rule: "mcp__claude_ai_Linear__save_issue", reach: "tool", of: "save_issue (claude_ai_Linear)" }],
      });
    }
  });

  test("builds its rule when Claude suggests only a mode: an edit in default mode", () => {
    const mode: PermissionUpdate[] = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
    expect(alwaysAllow("Write", { file_path: "/a" }, mode)).toEqual({
      rules: [{ toolName: "Write" }],
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Write" }], behavior: "allow", destination: "session" }],
      offered: [{ rule: "Write", reach: "tool", of: "Write" }],
    });
  });

  test("never remembers Bash as a whole", () => {
    expect(alwaysAllow("Bash", { command: " npm test " }, undefined)?.rules).toEqual([{ toolName: "Bash", ruleContent: "npm test" }]);
  });

  // Given as they are, Claude Code would read `rm -rf *` as every `rm -rf`.
  test("a command that holds a star is kept as itself, and given to Claude Code escaped", () => {
    const given: Array<[command: string, escaped: string]> = [
      ["rm -rf *", "rm -rf \\*"],
      ["ls *.ts | wc -l", "ls \\*.ts | wc -l"],
      ["find . -name \\*.log", "find . -name \\\\\\*.log"],
      ["grep 'a\\.b' c", "grep 'a\\.b' c"],
    ];
    for (const [command, escaped] of given) {
      const always = alwaysAllow("Bash", { command }, undefined);
      const rule = { toolName: "Bash", ruleContent: command };
      expect(always).toEqual({
        rules: [rule],
        updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: escaped }], behavior: "allow", destination: "session" }],
        offered: [{ rule: `Bash(${command})`, reach: "command", of: command }],
      });
      expect([command, ruleCovers(rule, "Bash", { command })]).toEqual([command, true]);
    }
    expect(["rm -rf src", "rm -rf", "rm -rf \\*"].filter((command) => ruleCovers({ toolName: "Bash", ruleContent: "rm -rf *" }, "Bash", { command }))).toEqual([]);
    // Its rule would read as a prefix: allowed once.
    expect(alwaysAllow("Bash", { command: "grep x:*" }, undefined)).toBeUndefined();
  });
});

describe("permissionResult", () => {
  const remember = alwaysAllow("mcp__notes__write_note", {}, undefined)!;
  test("always hands Claude Code the rules, with or without suggestions", () => {
    expect(permissionResult({ type: "allow", always: true }, { a: 1 }, remember)).toEqual({
      behavior: "allow",
      updatedInput: { a: 1 },
      updatedPermissions: remember.updatedPermissions,
    });
    const suggested = alwaysAllow("mcp__notes__write_note", {}, MCP_SUGGESTION);
    expect(permissionResult({ type: "allow", always: true }, {}, suggested)).toMatchObject({ updatedPermissions: MCP_SUGGESTION });
  });
  test("once, or nothing to remember, is a plain allow", () => {
    expect(permissionResult({ type: "allow", always: false }, {}, remember)).toEqual({ behavior: "allow", updatedInput: {} });
    expect(permissionResult({ type: "allow", always: true }, {}, undefined)).toEqual({ behavior: "allow", updatedInput: {} });
  });
});

describe("ruleCovers", () => {
  test("a tool rule covers that tool only; a server rule covers its tools", () => {
    expect(ruleCovers({ toolName: "mcp__a__x" }, "mcp__a__x", {})).toBe(true);
    expect(ruleCovers({ toolName: "mcp__a__x" }, "mcp__a__y", {})).toBe(false);
    expect(ruleCovers({ toolName: "mcp__a" }, "mcp__a__y", {})).toBe(true);
    expect(ruleCovers({ toolName: "mcp__a" }, "mcp__ab__y", {})).toBe(false);
  });

  test("Bash: exact text or prefix, the latter never for a chained command", () => {
    const exact = { toolName: "Bash", ruleContent: "make test" };
    const chained = { toolName: "Bash", ruleContent: "cd api && make > out.txt" };
    expect(ruleCovers(exact, "Bash", { command: "make test && rm a" })).toBe(false);
    expect(ruleCovers(chained, "Bash", { command: "cd api && make > out.txt" })).toBe(true);
    expect(ruleCovers(chained, "Bash", { command: "cd api && make > other.txt" })).toBe(false);
    const prefix = { toolName: "Bash", ruleContent: "npm run:*" };
    expect(ruleCovers(exact, "Bash", { command: "make test" })).toBe(true);
    expect(ruleCovers(exact, "Bash", { command: "make test2" })).toBe(false);
    expect(ruleCovers(prefix, "Bash", { command: "npm run build" })).toBe(true);
    expect(ruleCovers(prefix, "Bash", { command: "npm run" })).toBe(true);
    expect(ruleCovers(prefix, "Bash", { command: "npm runner" })).toBe(false);
    for (const command of ["npm run x && rm -rf /", "npm run x; rm a", "npm run x | sh", "npm run $(rm a)", "npm run `x`", "npm run x > f", "npm run x\nrm a"]) {
      expect(ruleCovers(prefix, "Bash", { command })).toBe(false);
    }
  });

  test("reads of an absolute folder: Read, Glob and Grep under it, never out of it", () => {
    const notes = { toolName: "Read", ruleContent: "//ws/.chauffeur/**" };
    expect(ruleCovers(notes, "Read", { file_path: "/ws/.chauffeur/attachments/a.png" })).toBe(true);
    expect(ruleCovers(notes, "Read", { file_path: "/ws/.chauffeur" })).toBe(true);
    expect(ruleCovers(notes, "Glob", { pattern: "*.png", path: "/ws/.chauffeur/attachments" })).toBe(true);
    expect(ruleCovers(notes, "Grep", { pattern: "x", path: "/ws/.chauffeur/notes.md" })).toBe(true);
    // Out of it: a sibling, `..`, a relative path, no path, a tool that does not read.
    expect(ruleCovers(notes, "Read", { file_path: "/ws/.chauffeur-other/a" })).toBe(false);
    expect(ruleCovers(notes, "Read", { file_path: "/ws/.chauffeur/../repo/.env" })).toBe(false);
    expect(ruleCovers(notes, "Read", { file_path: ".chauffeur/a.png" })).toBe(false);
    expect(ruleCovers(notes, "Glob", { pattern: "*.png" })).toBe(false);
    expect(ruleCovers(notes, "Write", { file_path: "/ws/.chauffeur/a.png" })).toBe(false);
    expect(ruleCovers(notes, "Bash", { command: "cat /ws/.chauffeur/a.png" })).toBe(false);
    // A single file.
    const file = { toolName: "Read", ruleContent: "//ws/a.png" };
    expect(ruleCovers(file, "Read", { file_path: "/ws/a.png" })).toBe(true);
    expect(ruleCovers(file, "Read", { file_path: "/ws/a.png.bak" })).toBe(false);
  });

  test("other rule contents are left to Claude Code", () => {
    expect(ruleCovers({ toolName: "Read", ruleContent: "/.chauffeur/**" }, "Read", { file_path: "/ws/.chauffeur/a" })).toBe(false);
    expect(ruleCovers({ toolName: "Read", ruleContent: "~/notes/**" }, "Read", { file_path: "/Users/me/notes/a" })).toBe(false);
    expect(ruleCovers({ toolName: "Read", ruleContent: "//ws/*.png" }, "Read", { file_path: "/ws/a.png" })).toBe(false);
    expect(ruleCovers({ toolName: "WebFetch", ruleContent: "domain:x.com" }, "WebFetch", { url: "https://x.com" })).toBe(false);
  });

  test("ruleText writes rules as Claude Code's settings do", () => {
    expect(ruleText({ toolName: "mcp__a__x" })).toBe("mcp__a__x");
    expect(ruleText({ toolName: "Bash", ruleContent: "npm run:*" })).toBe("Bash(npm run:*)");
  });
});

test("AlwaysAllowed keeps each rule once and finds the one covering a call", () => {
  const always = new AlwaysAllowed();
  always.add([{ toolName: "mcp__a__x" }, { toolName: "mcp__a__x" }]);
  expect(always.covering("mcp__a__x", {})).toEqual({ toolName: "mcp__a__x" });
  expect(always.covering("mcp__a__y", {})).toBeUndefined();
});

test("rules read back from the daemon seed a new session", () => {
  expect(parseRule("mcp__a__x")).toEqual({ toolName: "mcp__a__x" });
  expect(parseRule("Bash(npm run:*)")).toEqual({ toolName: "Bash", ruleContent: "npm run:*" });
  expect(parseRule(ruleText({ toolName: "Bash", ruleContent: "echo (a)" }))).toEqual({ toolName: "Bash", ruleContent: "echo (a)" });
  const always = new AlwaysAllowed(["mcp__a__x", "Bash(npm run:*)"]);
  expect(always.covering("mcp__a__x", {})).toBeDefined();
  expect(always.covering("Bash", { command: "npm run build" })).toBeDefined();
  // One command's, as it was typed: a star or an escape in it is its own.
  const typed = new AlwaysAllowed(["Bash(ls *)", "Bash(echo \\*)"]);
  const covered = ["ls *", "ls docs", "echo \\*", "echo *"].filter((command) => typed.covering("Bash", { command }));
  expect(covered).toEqual(["ls *", "echo \\*"]);
});
