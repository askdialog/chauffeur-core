import { expect, test } from "bun:test";
import { bannerEnabled, DESKTOP_DEFAULTS, LEVEL_NAMES, LEVELS, levelOf, useDesktopNotifications } from "./desktopNotifications";

test("muting banners preserves category choices and leaves the badge on", () => {
  const initial = useDesktopNotifications.getState();
  try {
    useDesktopNotifications.setState({ finished: false, banners: false });
    expect(bannerEnabled()).toBeFalse();
    expect(bannerEnabled("needs_input")).toBeFalse();
    expect(useDesktopNotifications.getState().badge).toBeTrue();
    useDesktopNotifications.setState({ banners: true });
    expect(bannerEnabled("finished")).toBeFalse();
    expect(bannerEnabled("needs_input")).toBeTrue();
  } finally {
    useDesktopNotifications.setState(initial);
  }
});

test("Calm, Balanced and Everything are choices of the events; any other is the user's own, and none of them is off", () => {
  const level = (change: Partial<typeof DESKTOP_DEFAULTS>) => levelOf({ ...DESKTOP_DEFAULTS, ...change });
  for (const name of LEVEL_NAMES) expect(level(LEVELS[name])).toBe(name);
  expect([level({}), level({ finished: false }), level({ needs_input: false }), level({ banners: false })]).toEqual(["everything", "balanced", "custom", "off"]);
  // The Dock's badge is apart.
  expect(level({ badge: false, count: false })).toBe("everything");
});
