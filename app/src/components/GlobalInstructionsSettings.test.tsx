import { expect, spyOn } from "bun:test";
import type { GlobalInstructions, InstructionChangeParams } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const file = import.meta.path;

const texts = (part: string) =>
  [...document.querySelectorAll(`[data-testid="instructions-${part}"] [data-testid="instruction-shown"]`)].map((p) => p.textContent);

domTest("Settings › Global instructions shows both files in three parts and sends each change with the versions shown", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const { client } = await import("@/state/app");
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  let all: GlobalInstructions = {
    claude: { agent: "claude", path: "~/.claude/CLAUDE.md", version: "c1" },
    codex: { agent: "codex", path: "~/.codex/AGENTS.override.md", replaces: "~/.codex/AGENTS.md", version: "x1" },
    instructions: [
      { text: "Answer in French.", claude: ["Memory"], codex: [] },
      { text: "Render with concurrency 1.", claude: ["Memory", "Videos"] },
      { text: "Refuse PRs against main.", codex: [] },
    ],
  };
  const sent: InstructionChangeParams[] = [];
  let editedMeanwhile = false;
  const call = spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "instructions.get") return all;
    if (method === "instructions.change") {
      // The mock answers every method: this one's params are a change's.
      const request = params as InstructionChangeParams;
      const change = request.change;
      sent.push(request);
      if (editedMeanwhile) {
        editedMeanwhile = false;
        all = { ...all, codex: { ...all.codex, version: "x2" }, instructions: [...all.instructions, { text: "Typed in a terminal.", codex: [] }] };
        throw new RpcCallError("instructions.change", { code: 409, message: "~/.codex/AGENTS.override.md changed since it was shown", data: { changed: "codex" } });
      }
      if (change.kind === "share") {
        all = { ...all, codex: { ...all.codex, version: "x3" }, instructions: all.instructions.map((i) => (i.text === change.text ? { ...i, codex: [] } : i)) };
      }
      if (change.kind === "add") {
        all = { ...all, claude: { ...all.claude, version: "c2" }, instructions: [...all.instructions, { text: change.text, claude: [] }] };
      }
      return all;
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  try {
    await render(<GlobalInstructionsSettings />);
    await until(() => texts("both").length === 1);
    expect(texts("both")).toEqual(["Answer in French."]);
    expect(texts("claude")).toEqual(["Render with concurrency 1."]);
    expect(texts("codex")).toEqual(["Refuse PRs against main."]);
    expect(document.querySelector('[data-testid="instruction-file-codex"]')?.textContent).toBe("Codex reads ~/.codex/AGENTS.override.md, in place of ~/.codex/AGENTS.md");
    expect(document.querySelector('[data-testid="instruction-file-vibe"]')?.textContent).toContain("Mistral Vibe has no global instruction file");

    // Claude's own instruction goes to Codex's file too.
    await click('[data-testid="instructions-claude"] [data-testid="instruction-share"]');
    await until(() => texts("both").length === 2);
    expect(sent.at(-1)).toEqual({ change: { kind: "share", text: "Render with concurrency 1.", from: "claude" }, claude_version: "c1", codex_version: "x1" });

    // A file changed in a terminal meanwhile: refused, and the page shows it as it now is.
    editedMeanwhile = true;
    await fill('[data-testid="instruction-new"]', "Keep answers short.");
    await click('[data-testid="instruction-target-claude"]');
    await click('[data-testid="instruction-add-button"]');
    await until(() => texts("codex").includes("Typed in a terminal."));
    expect(sent.at(-1)?.codex_version).toBe("x3");

    // Sent again, with the versions now shown.
    await click('[data-testid="instruction-add-button"]');
    await until(() => texts("claude").includes("Keep answers short."));
    expect(sent.at(-1)).toEqual({ change: { kind: "add", text: "Keep answers short.", agents: ["claude"] }, claude_version: "c1", codex_version: "x2" });
    expect((document.querySelector('[data-testid="instruction-new"]') as HTMLTextAreaElement | null)?.value).toBe("");
  } finally {
    await render(null);
    call.mockRestore();
  }
});

domTest("Settings › Global instructions offers no change to a file it cannot read, and says why", file, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { GlobalInstructionsSettings } = await import("./GlobalInstructionsSettings");
  const all: GlobalInstructions = {
    claude: { agent: "claude", path: "~/.claude/CLAUDE.md", problem: "~/.claude/CLAUDE.md is a symbolic link: Chauffeur changes only a regular file" },
    codex: { agent: "codex", path: "~/.codex/AGENTS.md" },
    instructions: [],
  };
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "instructions.get") return all;
    throw new Error(`Unexpected RPC: ${method}`);
  });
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
