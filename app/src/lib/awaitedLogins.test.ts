import { describe, expect, test } from "bun:test";
import type { RoutineInfo } from "@chauffeur/protocol";
import { awaitedLogins, goWithout } from "./awaitedLogins";

describe("the logins automations go without", () => {
  const aws = { name: "aws", label: "AWS (staging)" };
  const routine = (name: string, ...logins: { name: string; label: string }[]) => ({ id: name, spec: { name }, last_run: { logins } }) as unknown as RoutineInfo;

  test("each is asked once, for all those that wait for it", () => {
    const seo = routine("SEO report", { name: "gsc", label: "Search Console" }, aws);
    const costs = routine("Costs", aws);
    const awaited = awaitedLogins([seo, routine("Triage"), costs, { id: "never", last_run: null } as RoutineInfo]);
    expect(awaited.map(({ login, routines }) => [login.label, routines])).toEqual([
      ["Search Console", [seo]],
      ["AWS (staging)", [seo, costs]],
    ]);
    // Two repos may name two services alike.
    expect(awaitedLogins([costs, routine("Other", { ...aws, label: "AWS (production)" })])).toHaveLength(2);
  });

  test("those that go without one are named, a few of them", () => {
    const named = (...names: string[]) => goWithout(names.map((name) => routine(name)));
    expect(named("SEO report")).toBe("SEO report goes without it");
    expect(named("SEO report", "Costs")).toBe("SEO report and Costs go without it");
    expect(named("SEO report", "Costs", "Triage")).toBe("SEO report, Costs and Triage go without it");
    expect(named("SEO report", "Costs", "Triage", "Digest")).toBe("SEO report, Costs and 2 others go without it");
  });
});
