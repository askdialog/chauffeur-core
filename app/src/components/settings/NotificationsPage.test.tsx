import { expect } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";
import { settingsWindow } from "@/test/settingsWindow";

domTest("a level sets the four events, an event chosen apart makes it the user's own, and any level turns notifications on again", import.meta.path, async (dom) => {
  const { click } = dom;
  const { useDesktopNotifications } = await import("@/lib/desktopNotifications");
  await settingsWindow(dom, { link: "notifications" });
  const says = () => {
    const line = document.querySelector('[data-setting="notify-banners"]');
    const pressed = [...(line?.querySelectorAll('[aria-pressed="true"]') ?? [])].map((level) => level.textContent);
    return [pressed.join(), line?.querySelector("#setting-notify-banners-hint")?.textContent];
  };
  const events = () => {
    const { banners, needs_input, failed, comments, finished } = useDesktopNotifications.getState();
    return [banners, needs_input, failed, comments, finished];
  };
  expect([says(), events()]).toEqual([["Everything", "Every event, each finished turn included."], [true, true, true, true, true]]);
  await click('[data-testid="level-calm"]');
  expect([says(), events()]).toEqual([["Calm", "Only when an agent waits for you."], [true, true, false, false, false]]);

  await click('[data-testid="settings-advanced"]');
  expect(document.querySelector('button[data-testid="notify-kinds"]')?.textContent).toBe("1 of 4");
  await click('button[data-testid="notify-kinds"]');
  await click('[data-testid="notify-finished"]');
  await click('[data-testid="settings-back"]');
  expect([says(), events()]).toEqual([["", "The events you chose under Advanced."], [true, true, false, false, true]]);
  expect(document.querySelector('[data-testid="notify-banners"]')?.textContent).toBe("CalmBalancedEverythingCustom");

  await click('button[data-testid="notify-kinds"]');
  await click('[data-testid="show-notifications"]');
  expect(document.querySelector('[data-testid="notify-finished"]')?.hasAttribute("disabled")).toBe(true);
  await click('[data-testid="settings-back"]');
  expect([says()[1], document.querySelector('button[data-testid="notify-kinds"]')?.textContent]).toEqual(["Nothing: notifications are off.", "0 of 4"]);
  await click('[data-testid="level-balanced"]');
  expect([says()[0], events()]).toEqual(["Balanced", [true, true, true, true, false]]);

  await click('[data-testid="notify-banners-back"]');
  expect([says()[0], events()]).toEqual(["Everything", [true, true, true, true, true]]);
});

domTest("without a share service, nobody mentions the user or comments: the event is not offered", import.meta.path, async (dom) => {
  const { useApp } = await import("@/state/app");
  await settingsWindow(dom, { link: "notifications" });
  const kinds = () => document.querySelector('button[data-testid="notify-kinds"]')?.textContent;
  await act(async () => useApp.setState({ identity: { ...useApp.getState().identity!, can_share: false } }));
  await dom.click('[data-testid="settings-advanced"]');
  expect(kinds()).toBe("3 of 3");
  expect(document.querySelector("#setting-notify-kinds-hint")?.textContent).toBe("Questions, errors, finished work.");
  await dom.click('button[data-testid="notify-kinds"]');
  expect(document.querySelector('[data-testid="notify-comments"]')).toBeNull();
  expect(document.querySelector('[data-testid="notify-finished"]')).not.toBeNull();
});
