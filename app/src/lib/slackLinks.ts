import type { SlackContext } from "@chauffeur/protocol";
import { isTauri } from "./native";
import { errorMessage } from "./rpc";

/** Serializes imports and coalesces the OS's startup/event duplicate without losing later links. */
export function slackLinkReceiver(
  take: () => Promise<string[]>,
  read: (link: string) => Promise<SlackContext>,
  prefill: (prompt: string) => void,
  report: (message: string, error: boolean) => void,
): () => Promise<void> {
  const seen = new Set<string>();
  let pending = Promise.resolve();
  return () => {
    pending = pending.then(async () => {
      for (const link of await take()) {
        if (seen.has(link)) continue;
        seen.add(link);
        if (seen.size > 128) seen.delete(seen.values().next().value!);
        try {
          const context = await read(link);
          prefill(context.prompt);
          if (context.warning) report(context.warning, false);
        } catch (error) {
          seen.delete(link);
          report(errorMessage(error), true);
        } finally {
          // Allow reopening a cancelled form with the same link.
          setTimeout(() => seen.delete(link), 2000);
        }
      }
    }).catch((error: unknown) => report(`Impossible d’ouvrir le message Slack : ${errorMessage(error)}`, true));
    return pending;
  };
}

/** Registers before draining startup links, so opening the app and opening an idle app behave alike. */
export async function listenForSlackLinks(
  prefill: (prompt: string) => void,
  report: (message: string, error: boolean) => void,
): Promise<void> {
  if (!isTauri) return;
  const { client, openSettings, useApp } = await import("@/state/app");
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const drain = slackLinkReceiver(
    () => invoke<string[]>("take_slack_links"),
    async (link) => {
      const status = await client.call("slack.status", {});
      if (!status.identity) {
        openSettings(true, "slack");
        throw new Error("Connecte ton compte Slack, puis rouvre le message depuis Slack.");
      }
      return client.call("slack.context", { link });
    },
    prefill,
    report,
  );
  await listen("slack-open", drain);
  await drain();
  const receive = slackDesktopReceiver(
    (ack) => client.call("slack.receive", { focused: document.hasFocus(), ack }),
    (link) => client.call("slack.context", { link }),
    prefill,
    () => invoke("focus_slack_desktop"),
    report,
    (signedOut) => {
      if (useApp.getState().slackSignedOut !== signedOut) useApp.setState({ slackSignedOut: signedOut });
    },
  );
  const poll = async () => {
    await receive();
    setTimeout(() => void poll(), 3000);
  };
  void poll();
}

/** How long the imports service may answer with an error before the user hears of it. */
export const SLACK_OUTAGE_GRACE = 60_000;

/** Retries lost acknowledgements without appending the same import twice. Reports sustained
 * outages, once the service answered with errors alone for a minute, and a message that fails to
 * load once per message; says after each answer whether the desktop's session is over. In French,
 * as the integration's settings are. */
export function slackDesktopReceiver(
  receive: (ack: string | null) => Promise<{ link: string | null; signed_out: boolean; unanswered?: boolean }>,
  read: (link: string) => Promise<SlackContext>,
  prefill: (prompt: string) => void,
  focus: () => Promise<void>,
  report: (message: string, error: boolean) => void,
  signedOut: (over: boolean) => void,
  now: () => number = Date.now,
  isOnline: () => boolean = () => navigator.onLine !== false,
): () => Promise<void> {
  let ack: string | null = null;
  let failingSince: number | null = null;
  let outageReported = false;
  let failedLink: string | null = null;
  return async () => {
    let link: string | null = null;
    try {
      if (isOnline()) {
        const delivery = await receive(ack);
        // Neither an outage nor the end of one.
        if (delivery.unanswered) return;
        link = delivery.link;
        signedOut(delivery.signed_out);
      }
    } catch (error) {
      // The network may have gone offline while the request was in flight.
      if (isOnline()) {
        failingSince ??= now();
        if (!outageReported && now() - failingSince >= SLACK_OUTAGE_GRACE) {
          report(errorMessage(error), true);
          outageReported = true;
        }
        return;
      }
    }
    failingSince = null;
    outageReported = false;
    if (!link) return;
    try {
      const token = new URL(link).pathname.slice(1);
      if (token === ack) return;
      const context = await read(link);
      prefill(context.prompt);
      ack = token;
      failedLink = null;
      if (context.warning) report(context.warning, false);
      await focus();
    } catch (error) {
      if (failedLink !== link) report(`Impossible d’ouvrir le message Slack : ${errorMessage(error)}`, true);
      failedLink = link;
    }
  };
}
