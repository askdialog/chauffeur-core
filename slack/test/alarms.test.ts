import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createSlackHandler } from "../src/server";

const secret = "test-signing-secret";
const now = 1_800_000_000_000;
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

const alarm = {
  type: "message", subtype: "bot_message", channel: "CALARM", ts: "1800000000.000100", username: "AWS",
  text: "The resource enrichBlogpostFunction-production triggered an alarm for the metric Errors, see logs &lt;https://eu-west-1.console.aws.amazon.com/cloudwatch/home#logsV2&gt;",
};
function event(value: unknown, at = now, key = secret) {
  const body = JSON.stringify(value);
  const timestamp = String(at / 1000);
  const signature = `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return new Request("https://share.example.com/slack/events", { method: "POST", body, headers: {
    "x-slack-request-timestamp": timestamp, "x-slack-signature": signature,
  } });
}
const posted = (message: unknown, team = "T1") => event({ type: "event_callback", team_id: team, event_id: "Ev1", event: message });
function desktop(credential: string, alarms: boolean, alarm_ack: string | null = null) {
  return new Request("https://share.example.com/slack/desktop", {
    method: "POST", headers: { authorization: `Bearer ${credential}` },
    body: JSON.stringify({ focused: false, ack: null, alarms, alarm_ack }),
  });
}
function setup(clock = () => now, slackUp = true) {
  const calls: string[] = [];
  const network = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (!slackUp) return Response.json({ ok: false, error: "ratelimited" });
    if (url.endsWith("chat.getPermalink")) return Response.json({ ok: true, permalink: "https://acme-test.slack.com/archives/CALARM/p1800000000000100" });
    if (url.endsWith("conversations.info")) return Response.json({ ok: true, channel: { name: "aws-alarm-notification" } });
    return Response.json({ ok: false });
  }) as typeof fetch;
  const handler = createSlackHandler({
    signingSecret: secret, botToken: "test-token", teamId: "T1", publicUrl: "https://share.example.com", fetch: network, now: clock,
    identity: request => {
      const credential = request.headers.get("authorization");
      return credential ? { user_id: credential === "Bearer colleague" ? "U2" : "U1", team_id: "T1" } : null;
    },
    alarmChannels: ["CALARM"],
  });
  closers.push(handler.close);
  return { ...handler, calls };
}

test("Slack's URL verification is answered only when signed", async () => {
  const app = setup();
  const challenge = { type: "url_verification", challenge: "abc" };
  expect(await (await app.handle(event(challenge))).json()).toEqual({ challenge: "abc" });
  expect((await app.handle(event(challenge, now, "wrong"))).status).toBe(401);
  expect((await app.handle(event(challenge, now - 301_000))).status).toBe(401);
});

test("a new message of a watched channel reaches a desktop that asks for alarms, with its link and text", async () => {
  const app = setup();
  expect((await app.handle(posted(alarm))).status).toBe(200);
  expect(await (await app.handle(desktop("mac", false))).json()).toEqual({ link: null });
  const delivery = await (await app.handle(desktop("mac", true))).json();
  expect(delivery.link).toBeNull();
  expect(delivery.alarm.id).toMatch(/^[\w-]{43}$/);
  expect(delivery.alarm.prompt).toBe([
    "Alarme Slack — #aws-alarm-notification",
    "https://acme-test.slack.com/archives/CALARM/p1800000000000100",
    "",
    "AWS — 2027-01-15T08:00:00.000Z",
    "The resource enrichBlogpostFunction-production triggered an alarm for the metric Errors, see logs <https://eu-west-1.console.aws.amazon.com/cloudwatch/home#logsV2>",
  ].join("\n"));
});

test("an alarm opens once per Slack user, on the desktop that acknowledges it", async () => {
  let time = now;
  const app = setup(() => time);
  await app.handle(posted(alarm));
  await app.handle(posted(alarm)); // Slack's retry
  const first = await (await app.handle(desktop("mac", true))).json();
  // Another desktop of the same user waits while the first holds the alarm.
  expect(await (await app.handle(desktop("laptop", true))).json()).toEqual({ link: null, alarm: null });
  // A colleague who asked for alarms gets it too.
  expect((await (await app.handle(desktop("colleague", true))).json()).alarm.id).toBe(first.alarm.id);
  // The holder gets it again until it acknowledges, then never again.
  expect(await (await app.handle(desktop("mac", true))).json()).toEqual(first);
  expect(await (await app.handle(desktop("laptop", true, first.alarm.id))).json()).toEqual({ link: null, alarm: null });
  expect(await (await app.handle(desktop("mac", true, first.alarm.id))).json()).toEqual({ link: null, alarm: null });
  time += 120_000;
  expect(await (await app.handle(desktop("laptop", true))).json()).toEqual({ link: null, alarm: null });
});

test("an unacknowledged alarm moves to another desktop of the user, and expires after an hour", async () => {
  let time = now;
  const app = setup(() => time);
  await app.handle(posted(alarm));
  const first = await (await app.handle(desktop("mac", true))).json();
  time += 61_000;
  expect((await (await app.handle(desktop("laptop", true))).json()).alarm.id).toBe(first.alarm.id);
  time += 60 * 60 * 1000;
  expect(await (await app.handle(desktop("laptop", true))).json()).toEqual({ link: null, alarm: null });
});

test("only new top-level messages of watched channels of this workspace are alarms", async () => {
  const app = setup();
  expect((await app.handle(posted(alarm, "TOTHER"))).status).toBe(403);
  for (const message of [
    { ...alarm, channel: "COTHER" },
    { ...alarm, subtype: "message_changed" },
    { ...alarm, subtype: "channel_join" },
    { ...alarm, thread_ts: "1800000000.000001" },
    { ...alarm, ts: "not a timestamp" },
    { ...alarm, type: "reaction_added" },
  ]) expect((await app.handle(posted(message))).status).toBe(200);
  expect(await (await app.handle(desktop("mac", true))).json()).toEqual({ link: null, alarm: null });
  expect(app.calls).toHaveLength(0);
});

test("an alarm opens even when Slack cannot give its link or its channel's name", async () => {
  const app = setup(() => now, false);
  await app.handle(posted({ ...alarm, subtype: undefined, user: "UBOT", username: undefined }));
  const { alarm: delivered } = await (await app.handle(desktop("mac", true))).json();
  expect(delivered.prompt.split("\n").slice(0, 3)).toEqual(["Alarme Slack — #CALARM", "", "UBOT — 2027-01-15T08:00:00.000Z"]);
});

test("a desktop poll with a malformed alarm acknowledgement is refused", async () => {
  const app = setup();
  const bad = new Request("https://share.example.com/slack/desktop", {
    method: "POST", headers: { authorization: "Bearer mac" }, body: JSON.stringify({ focused: false, alarms: "yes" }),
  });
  expect((await app.handle(bad)).status).toBe(400);
  expect((await app.handle(desktop("mac", true, "short"))).status).toBe(400);
});
