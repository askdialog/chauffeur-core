import { expect, spyOn } from "bun:test";
import type { OllamaPull, OllamaStatus } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";
import { firstRunDaemon } from "@/test/firstRunDaemon";

const button = () => document.querySelector("button")!;
const text = () => document.querySelector('[data-testid="local-model"]')?.textContent ?? "";
const NONE: OllamaStatus = { executable: null, own: false, version: "1", running: "stopped", install: "brew install ollama", download_size: 200e6, installing: null, pulls: [], models: [] };
const pull = (more: Partial<OllamaPull>): OllamaPull => ({ model: "qwen3.8", status: "pulling manifest", completed: 0, total: 0, error: null, ...more });

/** Where a download is, read as often as it changes. */
function readOften() {
  const every = globalThis.setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => every(run, 1)) as typeof setInterval);
}

domTest("one click gets Ollama, then the model, then goes on with it", import.meta.path, async ({ render, click, until }) => {
  readOften();
  const { daemon, asked } = await firstRunDaemon({ ollama: NONE });
  const { LocalModel } = await import("./LocalModel");
  const used: string[] = [];
  await render(<LocalModel onUse={(model) => used.push(model)} />);
  await until(() => !button().disabled);
  daemon.ollama = { ...NONE, installing: { phase: "downloading", completed: 50e6, total: 200e6, error: null } };
  await click("button");
  await until(() => text().includes("Downloading Ollama, 25%"));
  expect([asked("ollama.install").length, asked("ollama.pull").length]).toEqual([1, 0]);
  daemon.ollama = { ...NONE, executable: "/ollama" };
  await until(() => asked("ollama.pull").length === 1);
  expect(asked("ollama.pull")).toEqual([{ model: "qwen3.8" }]);
  daemon.ollama = { ...NONE, executable: "/ollama", models: [{ name: "qwen3.8" } as never] };
  await until(() => text().includes("is here"));
  await act(async () => button().click());
  expect(used).toEqual(["ollama/qwen3.8"]);
  expect(asked("ollama.pull")).toHaveLength(1);
});

domTest("a download cut short starts again on Try again, though the daemon keeps why it stopped", import.meta.path, async ({ render, click, until }) => {
  readOften();
  const { daemon, asked } = await firstRunDaemon({ ollama: { ...NONE, executable: "/ollama", pulls: [pull({ error: "connection reset" })] } });
  const { LocalModel } = await import("./LocalModel");
  await render(<LocalModel onUse={() => {}} />);
  await until(() => text().includes("Could not download it: connection reset"));
  expect(button().textContent).toContain("Try again");
  daemon.ollama = { ...NONE, executable: "/ollama", pulls: [pull({ completed: 4e9, total: 18e9 })] };
  await click("button");
  await until(() => text().includes("22%"));
  expect(asked("ollama.pull")).toHaveLength(1);

  daemon.ollama = { ...NONE, installing: { phase: "downloading", completed: 0, total: 0, error: "no space left" } };
  await until(() => text().includes("no space left"));
  daemon.ollama = NONE;
  await click("button");
  expect(asked("ollama.install")).toHaveLength(1);
});
