import { expect, spyOn } from "bun:test";
import type { ReposListResult } from "@chauffeur/protocol";
import { act } from "react";
import { deferred, domTest } from "@/test/dom";
import { repo } from "@/test/repos";

domTest("workspace repo defaults are applied once and never undo an explicit empty choice", import.meta.path, async ({ render, until }) => {
  const { client, rememberRepos } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  const response = deferred<ReposListResult>();
  const rpc = spyOn(client, "call").mockImplementation(async () => response.promise);
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: null });
    return <output>{choice.pending ? "pending" : choice.selection.join(",")}</output>;
  }
  try {
    await render(<Probe />);
    expect(choice.pending).toBe(true);
    await act(async () => { response.resolve({ repos: [repo("default", true), repo("other")] }); });
    await until(() => !choice.pending);
    expect(choice.selection).toEqual(["default"]);
    await act(async () => { choice.clear(); });
    await act(async () => { rememberRepos([repo("later-default", true)]); });
    expect(choice).toMatchObject({ selection: [], sources: new Map(), pending: false, empty: true });
    await render(null);
  } finally {
    rpc.mockRestore();
  }
});

domTest("manual repo choices made during loading survive late defaults", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  const response = deferred<ReposListResult>();
  const rpc = spyOn(client, "call").mockImplementation(async () => response.promise);
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: null });
    return <output>{choice.selection.join(",")}</output>;
  }
  try {
    await render(<Probe />);
    await act(async () => { choice.toggle("manual"); });
    await act(async () => { response.resolve({ repos: [repo("default", true)] }); });
    await until(() => choice.repos !== null);
    expect(choice).toMatchObject({ selection: ["manual"], pending: false });
    await render(null);
  } finally {
    rpc.mockRestore();
  }
});

domTest("restored repo choices keep ticket ownership until the user takes over a repo", import.meta.path, async ({ render }) => {
  const { rememberRepos } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  rememberRepos([repo("default", true)]);
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: ["inherited"] });
    return <output>{choice.selection.join(",")}</output>;
  }
  await render(<Probe />);
  expect(choice.selection).toEqual(["inherited"]);
  await act(async () => { choice.addTicket("T-1", ["inherited", "ticket-only", "shared"]); });
  expect(choice.sources).toEqual(new Map([["ticket-only", ["T-1"]], ["shared", ["T-1"]]]));
  await act(async () => { choice.toggle("ticket-only"); });
  await act(async () => { choice.toggle("ticket-only"); });
  await act(async () => { choice.removeTicket("T-1"); });
  expect(choice.selection).toEqual(["inherited", "ticket-only"]);
  expect(choice.sources).toEqual(new Map());
  await act(async () => { rememberRepos([{ ...repo("renamed"), former_names: ["inherited"] }]); });
  expect(choice.selection).toEqual(["renamed", "ticket-only"]);
});

domTest("a failed initial catalog settles the workspace repo choice without waiting forever", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  const rpc = spyOn(client, "call").mockImplementation(async () => { throw new Error("Catalog offline"); });
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: null });
    return <output>{choice.pending ? "pending" : "ready"}</output>;
  }
  try {
    await render(<Probe />);
    await until(() => !choice.pending);
    expect(choice).toMatchObject({ selection: [], empty: true });
    expect(rpc.mock.calls).toEqual([["repos.cached", { refresh: false }]]);
    await render(null);
  } finally {
    rpc.mockRestore();
  }
});

domTest("a section chosen while the default repos load waits for them, and they give way to its repos", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  const response = deferred<ReposListResult>();
  const rpc = spyOn(client, "call").mockImplementation(async () => response.promise);
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: null });
    return <output>{choice.selection.join(",")}</output>;
  }
  const section = (id: string, repos?: string[]) => ({ id, name: id, folded: false, repos });
  try {
    await render(<Probe />);
    await act(async () => { choice.setSection(section("manual")); });
    await act(async () => { choice.setSection(section("group", ["other"])); });
    expect(choice).toMatchObject({ selection: [], pending: true, empty: false });
    await act(async () => { response.resolve({ repos: [repo("default", true), repo("other")] }); });
    await until(() => !choice.pending);
    expect(choice.selection).toEqual(["other"]);
    await act(async () => { choice.setSection(null); });
    expect(choice.selection).toEqual(["default"]);
    // Picked by hand, a repo stays; the click that makes it fit takes it out, and the default comes back after.
    await act(async () => { choice.toggle("picked"); });
    await act(async () => { choice.setSection(section("group", ["other"])); });
    expect(choice.selection).toEqual(["picked", "other"]);
    await act(async () => { choice.fitSection(section("group", ["other"])); });
    expect(choice.selection).toEqual(["other"]);
    await act(async () => { choice.setSection(null); });
    expect(choice.selection).toEqual(["default"]);
    await render(null);
  } finally {
    rpc.mockRestore();
  }
});

domTest("a repo picked while the default repos load keeps them out, and the section chosen before it applies", import.meta.path, async ({ render }) => {
  const { client } = await import("@/state/app");
  const { useWorkspaceRepoSelection } = await import("./useWorkspaceRepoSelection");
  const response = deferred<ReposListResult>();
  const rpc = spyOn(client, "call").mockImplementation(async () => response.promise);
  let choice!: ReturnType<typeof useWorkspaceRepoSelection>;
  function Probe() {
    choice = useWorkspaceRepoSelection({ selection: null });
    return <output>{choice.selection.join(",")}</output>;
  }
  try {
    await render(<Probe />);
    await act(async () => { choice.setSection({ id: "group", name: "group", folded: false, repos: ["other"] }); });
    await act(async () => { choice.toggle("manual"); });
    await act(async () => { response.resolve({ repos: [repo("default", true), repo("other")] }); });
    expect(choice).toMatchObject({ selection: ["other", "manual"], pending: false });
    await act(async () => { choice.setSection(null); });
    expect(choice.selection).toEqual(["manual"]);
    await act(async () => { choice.clear(); });
    expect(choice.selection).toEqual([]);
    await render(null);
  } finally {
    rpc.mockRestore();
  }
});
