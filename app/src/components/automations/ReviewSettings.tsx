// The settings of the daily and the weekly reviews, on the page of what they found
// (docs/adr/settings-in-nine-pages.md): whether they run, their model, and waking the Mac for them.
// Their hours and what they read are fixed.

import type { DailyReviewSettings } from "@chauffeur/protocol";
import { isMac } from "@/lib/keys";
import { openSettings } from "@/state/app";
import { useDaemonSettings } from "@/state/settings";
import { ModelControl } from "../settings/AgentsPage";
import { Line, Lines, Switch } from "../settings/Row";
import { Button, Spinner } from "../ui";

export function ReviewSettings() {
  const { settings, error, refused, read, update } = useDaemonSettings();
  if (!settings) {
    return error ? (
      <div role="alert" className="flex items-center gap-3 text-[12.5px] text-danger">
        <span className="min-w-0 selectable">Could not read the settings: {error}</span>
        <Button size="sm" onClick={read}>Retry</Button>
      </div>
    ) : <Spinner />;
  }
  const review = settings.daily_review;
  // As the settings window marks what changed: its first value comes from the daemon.
  const first = settings.defaults?.daily_review ?? review;
  // Written whole: from what it is once the change before is done.
  const change = (part: Partial<DailyReviewSettings>) => void update((now) => ({ daily_review: { ...now.daily_review, ...part } }));
  const own = review.agent ? { agent: review.agent, model: review.model ?? "", effort: review.effort, fast: review.fast ?? false } : undefined;
  const back = (changed: boolean, said: string, part: Partial<DailyReviewSettings>) => (changed ? { said, run: () => change(part) } : undefined);
  const onOff = (on: boolean) => (on ? "On" : "Off");
  return (
    <div className="mx-auto max-w-[720px] space-y-3" data-testid="review-settings">
      {(refused || settings.daily_review_error) && (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger selectable">{refused ? `Could not change it: ${refused}` : settings.daily_review_error}</p>
      )}
      <Lines>
        <Line id="daily-review-enabled" title="Daily and weekly reviews" hint="Your sessions read every day at 18:00, and the week on Sunday."
          back={back(review.enabled !== first.enabled, onOff(first.enabled), { enabled: first.enabled })}>
          <Switch id="daily-review-enabled" on={review.enabled} onChange={(enabled) => change({ enabled })} />
        </Line>
        <Line id="daily-review-model-override" title="Model" hint="For both reviews."
          back={back(!!own && !first.agent, "Same as new chats", { agent: null, model: null, effort: undefined, fast: undefined })}>
          <ModelControl id="daily-review-model-override" own={own} chatDefault={settings.chat_default ?? null}
            onChange={({ agent, model, effort, fast }) => change({ agent, model, effort, fast })} />
        </Line>
        {isMac && (
          <Line id="daily-review-wake" title="Wake the Mac for it" hint="After a day with sessions; macOS asks for your password once."
            back={back(review.wake !== first.wake, onOff(first.wake), { wake: first.wake })}
            below={review.wake && settings.power.keep_awake === "never" && (
              <p className="text-[12px] text-attention">
                Not while the Mac sleeps as usual: choose otherwise in{" "}
                <button type="button" className="underline underline-offset-2" onClick={() => openSettings(true, "keep-awake-never")}>Settings › This Mac</button>.
              </p>
            )}>
            <Switch id="daily-review-wake" on={review.wake} onChange={(wake) => change({ wake })} />
          </Line>
        )}
      </Lines>
      <p className="text-[12px] leading-relaxed text-muted" data-testid="weekly-review-settings">
        A review proposes, and changes nothing by itself: its proposals arrive in your Inbox. One that was missed runs when Chauffeur is back. The daily one also
        reads the last 7 days and the latest weekly review; the weekly one reads 4 weeks, then archives the daily ones, which stay under Past reviews.
      </p>
    </div>
  );
}
