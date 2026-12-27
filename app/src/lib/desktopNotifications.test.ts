import { expect, test } from "bun:test";
import { bannerEnabled, useDesktopNotifications } from "./desktopNotifications";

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
