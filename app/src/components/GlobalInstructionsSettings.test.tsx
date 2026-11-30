import { expect, spyOn } from "bun:test";
import type { GlobalInstructions, InstructionChangeParams } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const file = import.meta.path;

const texts = (part: string) =>
  [...document.querySelectorAll(`[data-testid="instructions-${part}"] [data-testid="instruction-shown"]`)].map((p) => p.textContent);

const shown = (): GlobalInstructions => ({
  claude: { agent: "claude", path: "~/.claude/CLAUDE.md", version: "c1" },
  codex: { agent: "codex", path: "~/.codex/AGENTS.override.md", replaces: "~/.codex/AGENTS.md", version: "x1" },
  instructions: [
    { text: "Answer in French.", claude: { headings: ["Memory"], nth: 0 }, codex: { headings: [], nth: 0 } },
    { text: "Render with concurrency 1.", claude: { headings: ["Memory", "Videos"], nth: 0 } },
    { text: "Refuse PRs against main.", codex: { headings: [], nth: 0 } },
  ],
});

/** A daemon answering `instructions.get` with `state()`, and each change with `onChange`. */
async function fakeDaemon(state: () => GlobalInstructions, onChange: (params: InstructionChangeParams) => GlobalInstructions) {
  const { client } = await import("@/state/app");
  return spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "instructions.get") return state();
    // The mock answers every method: this one's params are a change's.
    if (method === "instructions.change") return onChange(params as InstructionChangeParams);
    throw new Error(`Unexpected RPC: ${method}`);
  });
}

domTest("Settings › Global instructions shows both files in three parts and shares one agent's instruction with the other", file, async ({ render, click, until }) => {
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  let all = shown();
  const sent: InstructionChangeParams[] = [];
  const call = await fakeDaemon(() => all, (params) => {
    sent.push(params);
    all = { ...all, codex: { ...all.codex, version: "x2" }, instructions: all.instructions.map((i) => (i.text === "Render with concurrency 1." ? { ...i, codex: { headings: [], nth: 0 } } : i)) };
    return all;
  });
  try {
    await render(<GlobalInstructionsSettings />);
    await until(() => texts("both").length === 1);
    expect(texts("claude")).toEqual(["Render with concurrency 1."]);
    expect(texts("codex")).toEqual(["Refuse PRs against main."]);
    expect(document.querySelector('[data-testid="instruction-file-codex"]')?.textContent).toBe("Codex reads ~/.codex/AGENTS.override.md, in place of ~/.codex/AGENTS.md");
    expect(document.querySelector('[data-testid="instruction-file-vibe"]')?.textContent).toContain("Mistral Vibe has no global instruction file");
    await click('[data-testid="instructions-claude"] [data-testid="instruction-share"]');
    await until(() => texts("both").length === 2);
    expect(sent).toEqual([{ change: { kind: "share", text: "Render with concurrency 1.", from: { agent: "claude", nth: 0 } }, claude_version: "c1", codex_version: "x1" }]);
  } finally {
    await render(null);
    call.mockRestore();
  }
});

domTest("a file changed in a terminal meanwhile is shown again, and what the user typed stays for another try", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  let all = shown();
  const sent: InstructionChangeParams[] = [];
  let typedMeanwhile = true;
  const call = await fakeDaemon(() => all, (params) => {
    sent.push(params);
    if (typedMeanwhile) {
      typedMeanwhile = false;
      // An instruction typed in a terminal above the one being edited.
      all = { ...all, claude: { ...all.claude, version: "c2" }, instructions: [{ text: "Typed in a terminal.", claude: { headings: [], nth: 0 } }, ...all.instructions] };
      throw new RpcCallError("instructions.change", { code: 409, message: "~/.claude/CLAUDE.md changed since it was shown", data: { changed: "claude" } });
    }
    return all;
  });
  try {
    await render(<GlobalInstructionsSettings />);
    await until(() => texts("claude").length === 1);
    await click('[data-testid="instructions-claude"] [data-testid="instruction-edit"]');
    await fill('[data-testid="instruction-text"]', "Render with concurrency 1, always.");
    await click('[data-testid="instruction-save"]');
    await until(() => texts("claude").includes("Typed in a terminal."));
    expect((document.querySelector('[data-testid="instruction-text"]') as HTMLTextAreaElement | null)?.value).toBe("Render with concurrency 1, always.");
    await click('[data-testid="instruction-save"]');
    await until(() => sent.length === 2);
    expect(sent[1]).toEqual({ change: { kind: "edit", text: "Render with concurrency 1.", new_text: "Render with concurrency 1, always.", at: [{ agent: "claude", nth: 0 }] }, claude_version: "c2", codex_version: "x1" });
  } finally {
    await render(null);
    call.mockRestore();
  }
});

domTest("adding to one agent sends its file only, and the arrow keys choose where", file, async ({ render, click, fill, until }) => {
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  let all = shown();
  const sent: InstructionChangeParams[] = [];
  const call = await fakeDaemon(() => all, (params) => {
    sent.push(params);
    all = { ...all, instructions: [...all.instructions, { text: "Keep answers short.", codex: { headings: [], nth: 0 } }] };
    return all;
  });
  try {
    await render(<GlobalInstructionsSettings />);
    await until(() => texts("both").length === 1);
    const both = document.querySelector<HTMLElement>('[data-testid="instruction-target-both"]');
    expect(both?.tabIndex).toBe(0);
    both?.focus();
    both?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await until(() => document.querySelector('[data-testid="instruction-target-codex"]')?.getAttribute("aria-checked") === "true");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("instruction-target-codex");
    await fill('[data-testid="instruction-new"]', "Keep answers short.");
    await click('[data-testid="instruction-add-button"]');
    await until(() => texts("codex").includes("Keep answers short."));
    expect(sent[0]?.change).toEqual({ kind: "add", text: "Keep answers short.", agents: ["codex"] });
    expect((document.querySelector('[data-testid="instruction-new"]') as HTMLTextAreaElement | null)?.value).toBe("");
  } finally {
    await render(null);
    call.mockRestore();
  }
});

domTest("Settings › Global instructions offers no change to a file it cannot read, and says why", file, async ({ render, until }) => {
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  const all: GlobalInstructions = {
    claude: { agent: "claude", path: "~/.claude/CLAUDE.md", problem: "~/.claude/CLAUDE.md is a symbolic link: Chauffeur changes only a regular file" },
    codex: { agent: "codex", path: "~/.codex/AGENTS.md", version: "x0", missing: true },
    instructions: [],
  };
  const call = await fakeDaemon(() => all, () => all);
  try {
    await render(<GlobalInstructionsSettings />);
    await until(() => !!document.querySelector('[data-testid="instruction-file-claude"] [role="alert"]'));
    expect(document.querySelector('[data-testid="instruction-file-codex"]')?.textContent).toContain("no file yet");
    const targets = [...document.querySelectorAll('[data-testid^="instruction-target-"]')].map((b) => b.getAttribute("data-testid"));
    expect(targets).toEqual(["instruction-target-codex"]);
  } finally {
    await render(null);
    call.mockRestore();
  }
});
