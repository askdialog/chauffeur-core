import { readFile } from "node:fs/promises";
import { EVERYONE, NO_LIMITS } from "./accounts";
import { apnsSender } from "./apns";
import { fcmSender } from "./fcm";
import { mistralSessions } from "./mistral";
import { everyone, exceptBlocked, googleMobileAccess } from "./mobile-access";
import { startRelay } from "./server";

const adminToken = process.env.RELAY_ADMIN_TOKEN;
if (!adminToken)
  throw new Error("Set RELAY_ADMIN_TOKEN before starting the relay");
const port = Number(process.env.PORT ?? "41240");
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid PORT");
let emitted = 0;
let suppressed = 0;
function log(event: object) {
  // Bound volume under connection floods. No request objects or payloads.
  if (emitted++ < 200)
    console.info(JSON.stringify({ ts: new Date().toISOString(), ...event }));
  else suppressed++;
}
const summary = setInterval(() => {
  console.info(
    JSON.stringify({
      ts: new Date().toISOString(),
      event: "relay_health",
      uptimeSeconds: Math.floor(process.uptime()),
      rssBytes: process.memoryUsage().rss,
      suppressed,
      ...relay.usage(),
    }),
  );
  emitted = 0;
  suppressed = 0;
}, 60_000);
summary.unref();
const fcm = process.env.FCM_PROJECT
  ? fcmSender(process.env.FCM_PROJECT)
  : undefined;
const appleFields = [
  process.env.APNS_TEAM_ID,
  process.env.APNS_KEY_ID,
  process.env.APNS_KEY_FILE,
  process.env.APNS_TOPIC,
];
if (appleFields.some(Boolean) && !appleFields.every(Boolean))
  throw new Error(
    "Set APNS_TEAM_ID, APNS_KEY_ID, APNS_KEY_FILE and APNS_TOPIC together.",
  );
if (
  process.env.APNS_ENVIRONMENT &&
  !["production", "sandbox"].includes(process.env.APNS_ENVIRONMENT)
)
  throw new Error("APNS_ENVIRONMENT must be production or sandbox.");
const apns = appleFields.every(Boolean)
  ? apnsSender({
      teamId: process.env.APNS_TEAM_ID!,
      keyId: process.env.APNS_KEY_ID!,
      topic: process.env.APNS_TOPIC!,
      privateKey: await readFile(process.env.APNS_KEY_FILE!, "utf8"),
      sandbox: process.env.APNS_ENVIRONMENT === "sandbox",
    })
  : undefined;
const mobileAudience = process.env.MOBILE_GOOGLE_CLIENT_ID;
const mobileWorkspace = process.env.MOBILE_GOOGLE_WORKSPACE;
const mobileInvitations = process.env.MOBILE_INVITED_EMAILS;
const mobileAccess = process.env.MOBILE_ACCESS;
if (mobileAccess && mobileAccess !== "everyone")
  throw new Error("Set MOBILE_ACCESS to everyone, or leave it out to admit a Workspace and the addresses invited.");
const open = mobileAccess === "everyone";
if (open && (!mobileAudience || mobileWorkspace || mobileInvitations))
  throw new Error("With MOBILE_ACCESS=everyone, set MOBILE_GOOGLE_CLIENT_ID and neither MOBILE_GOOGLE_WORKSPACE nor MOBILE_INVITED_EMAILS.");
const googleRequired = process.env.MOBILE_REQUIRE_GOOGLE;
if (googleRequired !== undefined && googleRequired !== "true" && googleRequired !== "false")
  throw new Error("Set MOBILE_REQUIRE_GOOGLE to true or false.");
const requireGoogle = open || googleRequired === "true";
if (!open && (mobileAudience || mobileWorkspace || mobileInvitations || requireGoogle) && (!mobileAudience || !mobileWorkspace))
  throw new Error("Set MOBILE_GOOGLE_CLIENT_ID and MOBILE_GOOGLE_WORKSPACE together.");
const admitted = open
  ? everyone(mobileAudience!)
  : mobileAudience && mobileWorkspace
    ? googleMobileAccess(mobileAudience, mobileWorkspace.toLowerCase(), mobileInvitations?.split(",") ?? [])
    : undefined;
const blockedList = process.env.MOBILE_BLOCKED_ACCOUNTS_FILE;

function limit<Fallback extends number | undefined>(name: string, fallback: Fallback) {
  const value = process.env[name];
  if (!value) return fallback;
  if (!/^[1-9][0-9]{0,8}$/.test(value)) throw new Error(`Set ${name} to a whole number above zero.`);
  return Number(value);
}
const share = open ? EVERYONE : NO_LIMITS;
const relay = startRelay({
  adminToken,
  port,
  hostname: process.env.RELAY_HOST ?? "127.0.0.1",
  telemetry: log,
  requireGoogle,
  mobileAccess: admitted && blockedList ? exceptBlocked(admitted, blockedList) : admitted,
  maxRooms: limit("RELAY_MAX_ROOMS", open ? 4000 : 100),
  maxConnections: limit("RELAY_MAX_CONNECTIONS", open ? 4000 : 256),
  pushesPerMinute: limit("RELAY_PUSHES_PER_MINUTE", open ? 600 : 120),
  accounts: {
    ...share,
    voicePerMinute: limit("RELAY_ACCOUNT_VOICE_PER_MINUTE", share.voicePerMinute),
    voicePerDay: limit("RELAY_ACCOUNT_VOICE_PER_DAY", share.voicePerDay),
  },
  voice: process.env.MISTRAL_API_KEY
    ? mistralSessions(process.env.MISTRAL_API_KEY, undefined, limit("MISTRAL_SESSION_SECONDS", undefined))
    : undefined,
  voicePerDay: limit("RELAY_VOICE_PER_DAY", open ? 500 : Infinity),
  push:
    fcm || apns
      ? async (message) => {
          const sender = message.provider === "apns" ? apns : fcm;
          if (!sender)
            throw new Error(
              "Push provider unavailable; configure the relay before enabling notifications.",
            );
          return sender(message);
        }
      : undefined,
});
log({ event: "relay_started", port: relay.server.port });
process.on("SIGTERM", () => relay.stop());
process.on("SIGINT", () => relay.stop());
