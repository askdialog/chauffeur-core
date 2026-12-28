import { expect, spyOn } from "bun:test";
import type { AppSettings } from "@chauffeur/protocol";
import { act } from "react";
import { deferred, type DomTest, domTest } from "@/test/dom";
import { appSettings, settingsDaemon } from "@/test/settings";

const file = import.meta.path;
const first = appSettings().daily_review;
const setting = (id: string) => document.querySelector(`[data-setting="${id}"]`);

/** The reviews' page as a link to their settings opens it, its reviews not read yet. */
async function reviewsPage({ render, until }: DomTest, settings: Partial<AppSettings> = {}) {
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  const { client, openSettings, useApp } = await import("@/state/app");
  const { ReviewsPage } = await import("../ReviewsPage");
  const daemon = settingsDaemon(appSettings(settings));
  spyOn(client, "call").mockImplementation(daemon.call as never);
  const luna = { id: "luna", name: "luna", efforts: [], default_effort: null, resolved: null, description: "", supports_fast: false, is_default: true };
  useApp.setState({ models: [{ agent: "codex", models: [luna], error: null }], loadout: [{ agent: "codex", model: "luna", fast: false }], settingsOpen: true });
  await act(async () => openSettings(true, "daily-review"));
  await render(<ReviewsPage onOpenSource={async () => {}} />);
  await until(() => !!document.querySelector('[data-testid="review-settings"]'));
  return { daemon, useApp };
}

domTest("the settings of the reviews are a tab of their page, where the Settings window leads", file, async (dom) => {
  const { useApp } = await reviewsPage(dom);
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, page: "reviews", reviewsTab: null });
  expect(document.querySelector('[data-testid="reviews-tab-settings"]')?.getAttribute("aria-current")).toBe("page");
  expect([...document.querySelectorAll("[data-setting]")].map((line) => line.getAttribute("data-setting"))).toEqual(["daily-review-enabled", "daily-review-model-override", "daily-review-wake"]);
  await dom.click('[data-testid="reviews-tab-history"]');
  expect(document.querySelector('[data-testid="review-settings"]')).toBeNull();
  // The same link again, from the page itself.
  const { showReviewSettings } = await import("@/state/app");
  await act(async () => showReviewSettings());
  expect(document.querySelector('[data-testid="review-settings"]')).not.toBeNull();
});

domTest("a model of their own keeps the reviews' schedule and wake, and goes back to that of new chats", file, async (dom) => {
  const { daemon } = await reviewsPage(dom, { daily_review: { ...first, enabled: false, wake: true } });
  expect(setting("daily-review-enabled")?.textContent).toContain("Back to “On”");
  expect(setting("daily-review-model-override")?.textContent).toBe("ModelFor both reviews.Same as new chats");
  await dom.click('[data-testid="daily-review-model-override"] button');
  await dom.click("[data-popover] [role=option]");
  expect(daemon.settings.daily_review).toMatchObject({ enabled: false, wake: true, agent: "codex", model: "luna" });
  expect(setting("daily-review-model-override")?.textContent).toContain("Back to “Same as new chats”");
  await dom.click('[data-testid="daily-review-model-override-back"]');
  expect(daemon.settings.daily_review).toMatchObject({ enabled: false, wake: true, agent: null, model: null });
  await dom.click('[data-testid="daily-review-enabled-back"]');
  expect([daemon.settings.daily_review.enabled, setting("daily-review-enabled")?.querySelector('[data-testid$="-back"]')]).toEqual([true, null]);
});

domTest("a wake that sleep as usual would prevent says so, and leads to that setting", file, async (dom) => {
  const { power } = appSettings();
  const { useApp } = await reviewsPage(dom, { power: { ...power, keep_awake: "never" }, daily_review: { ...first, wake: true }, daily_review_error: "The daily review could not start" });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("The daily review could not start");
  await dom.click('[data-setting="daily-review-wake"] p button');
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsSection: "keep-awake-never" });
});

domTest("a change of the reviews' settings keeps what another window changed since they were read", file, async (dom) => {
  const { daemon } = await reviewsPage(dom);
  // As Automations turns them off (`setReviewsOn`).
  daemon.settings = { ...daemon.settings, daily_review: { ...first, enabled: false } };
  await dom.click('button[data-testid="daily-review-wake"]');
  expect(daemon.settings.daily_review).toMatchObject({ enabled: false, wake: true });
  expect(document.querySelector('button[data-testid="daily-review-enabled"]')?.getAttribute("aria-checked")).toBe("false");
});

domTest("two of the reviews' settings changed at once are both kept", file, async (dom) => {
  const { daemon } = await reviewsPage(dom);
  const { promise, resolve } = deferred<void>();
  daemon.slow = promise;
  await dom.click('button[data-testid="daily-review-enabled"]');
  await dom.click('button[data-testid="daily-review-wake"]');
  resolve();
  await dom.until(() => document.querySelector('button[data-testid="daily-review-wake"]')?.getAttribute("aria-checked") === "true");
  expect(daemon.settings.daily_review).toMatchObject({ enabled: false, wake: true });
});
