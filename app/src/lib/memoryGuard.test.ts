import { describe, expect, test } from "bun:test";
import type { MemoryWarning } from "@chauffeur/protocol";
import { culpritText, standingWarning, warningDetail, warningNotification, warningTitle } from "./memoryGuard";

const warning: MemoryWarning = {
  used_mb: 22_000,
  limit_mb: 19_660,
  total_mb: 32_768,
  closed_sessions: 2,
  culprits: [
    { what: "rustc", workspace_id: "w1", chat_id: "c1", memory_mb: 5017 },
    { what: "3 agents", workspace_id: "w2", chat_id: null, memory_mb: 3072 },
    { what: "Chauffeur's browser", workspace_id: null, chat_id: null, memory_mb: 2000 },
  ],
};
const names: Record<string, string> = { w1: "fast-build" };
const nameOf = (id: string) => names[id];

describe("the memory guard's warning", () => {
  test("a culprit is named with its workspace, falling back on its id", () => {
    expect(culpritText(warning.culprits[0]!, nameOf)).toBe("rustc in fast-build: 4.9 GB");
    expect(culpritText(warning.culprits[1]!, nameOf)).toBe("3 agents in w2: 3.0 GB");
    expect(culpritText(warning.culprits[2]!, nameOf)).toBe("Chauffeur's browser: 2.0 GB");
  });

  test("the heading and the detail say what is used and what was closed", () => {
    expect(warningTitle(warning)).toBe("Chauffeur uses 21.5 GB of 32.0 GB");
    expect(warningDetail(warning)).toStartWith("2 idle agents closed; still past the limit of 19.2 GB.");
    expect(warningDetail({ ...warning, closed_sessions: 0 })).toStartWith("No idle agent to close;");
  });

  test("the notification names the two heaviest", () => {
    expect(warningNotification(warning, nameOf)).toBe(
      "Chauffeur uses 21.5 GB of 32.0 GB. Most: rustc in fast-build: 4.9 GB, 3 agents in w2: 3.0 GB",
    );
    expect(warningNotification({ ...warning, culprits: [] }, nameOf)).toBe("Chauffeur uses 21.5 GB of 32.0 GB");
  });

  test("an app connecting after the warning shows it, unless the user closed that same warning", () => {
    expect(standingWarning(warning, null)).toEqual(warning);
    expect(standingWarning(null, warning)).toBeNull();
    expect(standingWarning(warning, { ...warning })).toBeNull();
    const newer = { ...warning, used_mb: 25_000 };
    expect(standingWarning(newer, warning)).toEqual(newer);
  });
});
