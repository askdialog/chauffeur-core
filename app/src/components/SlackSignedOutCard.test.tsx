import { expect, mock } from "bun:test";
import { domTest } from "@/test/dom";

// Each domTest runs in a process of its own; the mock is declared there only.
const opened: unknown[][] = [];
const inChild = process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`);
if (inChild) {
  mock.module("@/state/app", () => ({
    openSettings: (...args: unknown[]) => opened.push(args),
    useApp: (select: (state: unknown) => unknown) => select({ slackSignedOut: true }),
  }));
}
const { SlackSignedOutCard } = inChild ? await import("./SlackSignedOutCard") : { SlackSignedOutCard: () => null };

domTest("a Slack session that is over leads to its settings, until the card is closed", import.meta.path, async ({ render, click }) => {
  await render(<SlackSignedOutCard />);
  const card = () => document.querySelector('[data-testid="slack-signed-out"]');
  expect(card()?.textContent).toContain("Slack est déconnecté");
  await click('[data-testid="slack-signed-out-reconnect"]');
  expect(opened).toEqual([[true, "slack"]]);
  await click('[data-testid="slack-signed-out"] button[title="Fermer"]');
  expect(card()).toBeNull();
});
