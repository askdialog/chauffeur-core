import { expect, spyOn } from "bun:test";
import type { ReviewSubject, ReviewsInfo } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const subject = (state: ReviewSubject["state"]): ReviewSubject => ({
  id: "constructor",
  title: "Tickets go Done before anyone checks",
  summary: "",
  fix: { kind: "external", system: "Linear", steps: ["Add a To verify status"] },
  evidence: [],
  weight: { value: 20, occurrences: 1, counted: true, minutes_each: 20, cost_reason: "" },
  measure: { label: "tickets", counting: { kind: "user_messages", phrases: ["done"], whole_message: false }, weeks: [{ week_end: "2026-11-29", count: 1 }], counted_at: null },
  state,
  worse_since_declined: false,
  decisions: state === "open" ? [] : [{ id: "d", subject_ids: ["constructor"], action: "later", note: null, recorded_at: "2026-12-01T10:00:00Z", undone_at: null }],
  withdrawal: null,
  first_proposed: "2026-11-29T17:00:00Z",
  last_proposed: "2026-11-29T17:00:00Z",
});

const info = (state: ReviewSubject["state"]): ReviewsInfo => ({
  auto_refresh_enabled: false,
  source_seq: 1,
  projection: null,
  reports: [],
  followups: [],
  running: false,
  stale: false,
  last_error: null,
  coverage_start: "",
  coverage_end: "",
  next_weekly: null,
  subjects: [subject(state)],
  moved: [],
  counted_week: "2026-11-29",
});

const noSource = async () => {};

domTest("the number beside This week says what it counts, and the page opens on as many", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { ReviewsPage } = await import("./ReviewsPage");
  const two = { ...info("open"), subjects: [subject("open"), { ...subject("open"), id: "other" }, { ...subject("later"), id: "put off" }] };
  const rpc = spyOn(client, "call").mockImplementation(async (method) => (method === "reviews.info" ? two : {}));
  try {
    await render(<ReviewsPage onOpenSource={noSource} />);
    await until(() => document.querySelector('[data-testid="reviews-week-title"]') !== null);
    const number = document.querySelector<HTMLElement>('[data-testid="reviews-tab-week"] [title]');
    expect([number?.textContent, number?.title]).toEqual(["2", "2 proposals to decide"]);
    expect(document.querySelector('[data-testid="reviews-week-title"]')?.textContent).toBe("2 left to decide");
  } finally {
    rpc.mockRestore();
  }
});

domTest("a refused decision shows the daemon's reason on its card, which stays open", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { ReviewsPage } = await import("./ReviewsPage");
  const rpc = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "reviews.info") return info("open");
    if (method === "reviews.decide") throw new Error("Done is for an external change you made yourself");
    return {};
  });
  try {
    await render(<ReviewsPage onOpenSource={noSource} />);
    await until(() => document.querySelector('[data-testid="reviews-row-primary"]') !== null);
    await click('[data-testid="reviews-row-primary"]');
    await until(() => document.querySelector('[data-testid="reviews-refusal"]') !== null);
    expect(document.querySelector('[data-testid="reviews-refusal"]')?.textContent).toContain("Done is for an external change");
    expect(document.querySelector('[data-testid="reviews-subject"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="reviews-decided-row"]')).toBeNull();
  } finally {
    rpc.mockRestore();
  }
});

domTest("a page shown again while a decision is under way waits for its answer and never sends it twice", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { ReviewsPage } = await import("./ReviewsPage");
  const decided = deferred<ReviewsInfo>();
  let current = info("open");
  const rpc = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "reviews.info") return current;
    if (method === "reviews.decide") return decided.promise.then((next) => (current = next));
    return {};
  });
  try {
    await render(<ReviewsPage onOpenSource={noSource} />);
    await until(() => document.querySelector('[data-testid="reviews-row-later"]') !== null);
    await click('[data-testid="reviews-row-later"]');
    // Left for a source conversation, then back.
    await render(<div />);
    await render(<ReviewsPage key="again" onOpenSource={noSource} />);
    await until(() => document.body.textContent?.includes("Loading reviews") === true);
    expect(document.querySelector('[data-testid="reviews-row-later"]')).toBeNull();
    decided.resolve(info("later"));
    await until(() => document.querySelector('[data-testid="reviews-decided-row"][data-state="later"]') !== null);
    expect(rpc.mock.calls.filter(([method]) => method === "reviews.decide")).toHaveLength(1);
  } finally {
    rpc.mockRestore();
  }
});

domTest("a page shown again while a decision is under way reads the subjects once it is refused", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { ReviewsPage } = await import("./ReviewsPage");
  const decided = deferred<ReviewsInfo>();
  const rpc = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "reviews.info") return info("open");
    if (method === "reviews.decide") return decided.promise.then(() => Promise.reject(new Error("This subject is no longer in Reviews")));
    return {};
  });
  try {
    await render(<ReviewsPage onOpenSource={noSource} />);
    await until(() => document.querySelector('[data-testid="reviews-row-later"]') !== null);
    await click('[data-testid="reviews-row-later"]');
    await render(<div />);
    await render(<ReviewsPage key="again" onOpenSource={noSource} />);
    decided.resolve(info("open"));
    await until(() => document.querySelector('[data-testid="reviews-refusal"]') !== null);
    expect(document.querySelector('[data-testid="reviews-refusal"]')?.textContent).toContain("no longer in Reviews");
  } finally {
    rpc.mockRestore();
  }
});
