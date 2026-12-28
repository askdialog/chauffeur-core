import { expect, spyOn } from "bun:test";
import { act } from "react";
import { deferred, domTest } from "@/test/dom";

domTest("a picker with a loaded catalog offers the new model after updating Codex", import.meta.path, async ({ render, click, until }) => {
  const { client, loadModels, startApp, useApp } = await import("@/state/app");
  const { CodexCliSettings } = await import("./CodexUpdate");
  const { ModelPicker } = await import("./ModelPicker");
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscriptions = spyOn(client, "subscribe");
  const installer = deferred<void>();
  let version = "1.0";
  const status = () => ({ path: "/fake/codex", version, latest: "2.0", updating: false, error: null });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "codex.status") return status();
    if (method === "models.list") {
      const model = { id: version, name: "Sol " + version, efforts: [], default_effort: null, resolved: null, description: "", supports_fast: false, is_default: true };
      return { agents: [{ agent: "codex", models: [model], error: null }] };
    }
    if (method === "codex.update") {
      await installer.promise;
      version = "2.0";
      subscriptions.mock.calls[0]?.[1]({
        seq: null, ts: new Date().toISOString(),
        event: { scope: "registry", event: { type: "models_changed" } },
      });
      return { ...status(), updating: true };
    }
    throw new Error("Unexpected RPC " + method);
  });
  try {
    startApp();
    await loadModels();
    expect(useApp.getState().models?.[0]?.models[0]?.id).toBe("1.0");
    await render(<><CodexCliSettings /><ModelPicker value={{ agent: "codex", model: "2.0", effort: null, fast: false }} onChange={() => {}} /></>);
    await click('[data-testid="update-codex"]');
    expect(document.body.textContent).not.toContain("Codex chats run the new version");
    await act(async () => installer.resolve());
    await until(() => document.querySelector('[data-testid="codex-cli-state"]')?.textContent?.includes("the latest") === true);
    expect(document.querySelector('[data-testid="model-picker"]')?.textContent).toContain("Sol 2.0");
  } finally { call.mockRestore(); start.mockRestore(); subscriptions.mockRestore(); }
});

domTest("a chat that could not start for a broken Codex reinstalls it, then says to try again", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { ReinstallCodexRemedy } = await import("./CodexUpdate");
  const { UndeliveredContext } = await import("./chat/Undelivered");
  let reinstalled = false;
  let polls = 0;
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "codex.reinstall") {
      reinstalled = true;
      return { path: "/fake/codex", version: null, latest: "2.0", updating: true, error: null };
    }
    if (method === "codex.status") {
      polls += 1;
      return { path: "/fake/codex", version: "2.0", latest: "2.0", updating: false, error: null };
    }
    throw new Error("Unexpected RPC " + method);
  });
  const show = (undelivered: [string, boolean][]) =>
    render(
      <UndeliveredContext.Provider value={{ messages: new Map(undelivered), retry: null }}>
        <ReinstallCodexRemedy />
      </UndeliveredContext.Provider>,
    );
  try {
    await show([["m1", false]]);
    expect(document.body.textContent).toContain("Reinstall Codex");
    await click('[data-testid="reinstall-codex-remedy"] button');
    expect(reinstalled).toBe(true);
    expect(document.body.textContent).toContain("Reinstalling Codex…");
    await until(() => document.body.textContent === "Codex 2.0 is installed. Try again below.");
    expect(polls).toBeGreaterThan(0);
    // The message went, or may have: the user is not asked to send it twice.
    await show([]);
    expect(document.body.textContent).toBe("Codex 2.0 is installed.");
    await show([["m1", true]]);
    expect(document.body.textContent).toBe("Codex 2.0 is installed.");
  } finally { call.mockRestore(); }
});

domTest("a Codex not installed with npm shows how to reinstall it", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { ReinstallCodexRemedy } = await import("./CodexUpdate");
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "codex.reinstall") throw new Error("Chauffeur reinstalls a Codex installed with npm only (npm's global folder holds no Codex): reinstall Codex the way you installed it, with npm `npm install -g @openai/codex@latest`");
    throw new Error("Unexpected RPC " + method);
  });
  try {
    await render(<ReinstallCodexRemedy />);
    await click('[data-testid="reinstall-codex-remedy"] button');
    await until(() => document.body.textContent?.includes("npm install -g @openai/codex@latest") === true);
    expect(document.body.textContent).toContain("Reinstall Codex");
  } finally { call.mockRestore(); }
});
