import { expect, spyOn } from "bun:test";
import type { RoutineInfo, RoutineProposal } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("a proposed change says what was found and what was not checked, and is answered with a word", import.meta.path, async ({ render, click, fill, until }) => {
  const { client, useApp } = await import("@/state/app");
  const { Proposal } = await import("./Proposal");
  const routine = { id: "hunt", workspace_id: "w", error: null, spec: { name: "Security hunt" } } as unknown as RoutineInfo;
  const what = { title: "An order opens without being logged in.", evidence: "A test reads `order.ts`.", impact: "The address.", change: "1 file, 10 lines.", question: "Is it a real flaw?" };
  const proposal = (more: object = {}): RoutineProposal => ({ id: "p", chat_id: "run", created_at: "2026-12-27T09:04:00Z", what: { ...what, ...more } });
  const sent: unknown[] = [];
  const rpc = spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    sent.push([method, params]);
    return routine;
  }) as never);
  const buttons = () => [...document.querySelectorAll("button")].map((button) => button.textContent!.trim());
  try {
    useApp.setState({ routines: { hunt: routine } });
    await render(<Proposal routine={routine} proposal={proposal()} />);
    const text = document.body.textContent!;
    for (const part of [what.title, "How it knows", "order.ts", "The address.", "1 file, 10 lines.", what.question]) expect(text).toContain(part);
    expect(text).not.toContain("Not checked");
    expect(buttons()).toEqual(["Yes, do it", "No"]);

    let later = 0;
    await render(<Proposal routine={routine} proposal={proposal({ unverified: "Whether it was used.", yes: "Yes, fix it", no: "No, false alarm" })} onLater={() => later++} />);
    expect(document.body.textContent).toContain("Whether it was used.");
    expect(buttons()).toEqual(["Yes, fix it", "No, false alarm", "Later"]);
    await click("button:nth-of-type(3)");
    expect([later, sent.length]).toEqual([1, 0]);
    await fill('input[aria-label="A word with your answer"]', "  known since May ");
    await click("button:nth-of-type(2)");
    await until(() => sent.length === 1);
    expect(sent).toEqual([["routine.decide", { routine: "hunt", proposal: "p", accept: false, note: "known since May" }]]);
  } finally {
    rpc.mockRestore();
  }
});

domTest("while its answer is on its way, a proposal takes no other, nor a change of its note, wherever it shows", import.meta.path, async ({ render, click, fill, until }) => {
  const { client, useApp } = await import("@/state/app");
  const { Proposal } = await import("./Proposal");
  const routine = { id: "hunt", workspace_id: "w", error: null, spec: { name: "Security hunt" } } as unknown as RoutineInfo;
  const proposal: RoutineProposal = { id: "p", chat_id: "run", created_at: "2026-12-27T09:04:00Z", what: { title: "A flaw", evidence: "A test.", impact: "The address.", change: "1 file.", question: "Is it real?" } };
  const sent: unknown[] = [];
  let arrives = () => {};
  const rpc = spyOn(client, "call").mockImplementation((async (_method: string, params: unknown) => {
    sent.push(params);
    await new Promise<void>((resolve) => { arrives = resolve; });
    throw new Error("the daemon is away");
  }) as never);
  const notes = () => [...document.querySelectorAll<HTMLInputElement>('input[aria-label="A word with your answer"]')];
  const disabled = () => [...document.querySelectorAll("button")].map((button) => button.disabled);
  try {
    useApp.setState({ routines: { hunt: routine } });
    // Beside the Inbox's list and on its automation's page.
    await render(<><Proposal routine={routine} proposal={proposal} /><Proposal routine={routine} proposal={proposal} /></>);
    await fill('input[aria-label="A word with your answer"]', "known");
    await click("button:nth-of-type(1)");
    await until(() => sent.length === 1);
    expect(notes().map((note) => note.readOnly)).toEqual([true, true]);
    expect(disabled()).toEqual([true, true, true, true]);
    // Not taken: it can be answered again, with the same word.
    arrives();
    await until(() => !notes()[0]!.readOnly);
    expect(notes().map((note) => note.value)).toEqual(["known", "known"]);
    expect(disabled()).toEqual([false, false, false, false]);
    expect(sent).toHaveLength(1);
  } finally {
    rpc.mockRestore();
  }
});
