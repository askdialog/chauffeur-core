// The deploy scripts against a project that holds one relay already, with a gcloud of our own: what
// each of its calls names is all they touch. Nothing reaches Google.
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const deploy = (script: string) => new URL(`../deploy/${script}`, import.meta.url).pathname;
const account = (name: string) => `${name}@acme.iam.gserviceaccount.com`;
const machine = (name: string, domain: string, voice: string) => ({
  name, serviceAccounts: [{ email: account(name) }],
  metadata: { items: Object.entries({
    "chauffeur-relay-sha256": "1".repeat(64), "chauffeur-relay-artifact": `gs://acme-artifacts/relay-${"1".repeat(64)}.tar.gz`,
    "chauffeur-relay-domain": domain, "chauffeur-relay-secret": `${name}-admin`, "chauffeur-voice-secret": voice, "startup-script": "#!/bin/bash\n",
  }).map(([key, value]) => ({ key, value })) },
});
/** What is in the project: the team's relay, whose names must come out of nothing here, and the public one's key. */
const project = () => ({
  instances: { "team-relay": machine("team-relay", "192.0.2.10", "team-voice") } as Record<string, ReturnType<typeof machine>>,
  addresses: { "team-relay": "192.0.2.10" } as Record<string, string>,
  accounts: [account("team-relay")],
  /** Who reads each secret. */
  secrets: { "team-relay-admin": [account("team-relay")], "team-voice": [account("team-relay")], "public-voice": [] } as Record<string, string[]>,
});
type Project = ReturnType<typeof project>;

const gcloud = `
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const said = args.join(" ");
const flag = (name) => args.find((arg) => arg.startsWith("--" + name + "="))?.slice(name.length + 3);
const project = JSON.parse(readFileSync(process.env.PROJECT, "utf8"));
const reads = / (describe|get-iam-policy)( |$)/.test(" " + said);
if (!reads) {
  // Read whole, as gcloud would: the script that writes it would fail otherwise.
  const input = said.includes("--data-file=-") || said.startsWith("compute ssh") ? readFileSync(0, "utf8") : undefined;
  const files = Object.fromEntries((flag("metadata-from-file") ?? "").split(",").filter(Boolean).map((one) => { const at = one.indexOf("="); return [one.slice(0, at), readFileSync(one.slice(at + 1), "utf8")]; }));
  appendFileSync(process.env.CALLS, JSON.stringify({ args, input, files }) + "\\n");
}
const [group, kind, verb, name] = args;
const known = (there) => { if (!there) { console.error("NOT_FOUND"); process.exit(1); } };
if (group === "billing") console.log("True");
else if (said.startsWith("compute instances describe")) { known(project.instances[name]); console.log(flag("format") === "json" ? JSON.stringify(project.instances[name]) : project.instances[name].serviceAccounts[0].email); }
else if (said.startsWith("compute addresses describe")) { known(project.addresses[name]); console.log(project.addresses[name]); }
else if (said.startsWith("compute addresses create")) project.addresses[name] = "192.0.2.20";
else if (said.startsWith("iam service-accounts describe")) known(project.accounts.includes(name));
else if (said.startsWith("secrets describe")) known(project.secrets[verb]);
else if (said.startsWith("secrets get-iam-policy")) { known(project.secrets[verb]); for (const reader of project.secrets[verb]) console.log("serviceAccount:" + reader); }
else if (said.startsWith("secrets create")) project.secrets[verb] = [];
else if (said.startsWith("secrets versions describe")) console.log("ENABLED");
writeFileSync(process.env.PROJECT, JSON.stringify(project));
`;

const folders: string[] = [];
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });

type Call = { args: string[]; input?: string; files: Record<string, string> };
async function run(script: string, args: string[], env: Record<string, string>, state: Project = project()) {
  const folder = await mkdtemp(join(tmpdir(), "chauffeur-deploy-"));
  folders.push(folder);
  await writeFile(join(folder, "gcloud"), `#!${process.execPath}\n${gcloud}`);
  await chmod(join(folder, "gcloud"), 0o700);
  await writeFile(join(folder, "project"), JSON.stringify(state));
  await writeFile(join(folder, "calls"), "");
  const child = Bun.spawn(["bash", deploy(script), ...args], {
    env: { PATH: `${folder}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: folder, TMPDIR: folder, PROJECT: join(folder, "project"), CALLS: join(folder, "calls"), GCP_PROJECT: "acme", GCP_REGION: "europe-west1", GCP_ZONE: "europe-west1-b", RELAY_ARTIFACTS_BUCKET: "acme-artifacts", ...env },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, out, error] = [await child.exited, await new Response(child.stdout).text(), await new Response(child.stderr).text()];
  const calls = (await readFile(join(folder, "calls"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call);
  /** What changes something, by what it changes and for whom. */
  const changes = calls.map(({ args }) => args.filter((arg) => !arg.startsWith("--") || arg.startsWith("--member=")).join(" ").replace(/\S*\/relay\.tar\.gz /, "").replace(/relay-[0-9a-f]{64}/, "relay-<sha>"));
  return { code, said: out + error, calls, changes };
}

const second = { GCP_INSTANCE: "public-relay", RELAY_VOICE_SECRET: "public-voice" };
const settings = { MOBILE_ACCESS: "everyone", MOBILE_GOOGLE_CLIENT_ID: "public.apps.googleusercontent.com", RELAY_VOICE_PER_DAY: "300" };

test("a second relay is made on a machine, an address, an account and secrets of its own", async () => {
  const { code, said, calls, changes } = await run("gcp.sh", ["relay.example.com"], { ...second, ...settings, GCP_MACHINE_TYPE: "e2-medium", RELAY_MEMORY: "1g" });
  expect(code, said).toBe(0);
  const mine = `--member=serviceAccount:${account("public-relay")}`;
  expect(changes).toEqual([
    "services enable compute.googleapis.com secretmanager.googleapis.com storage.googleapis.com iap.googleapis.com fcm.googleapis.com",
    "iam service-accounts create public-relay",
    "secrets create public-relay-admin",
    "secrets versions add public-relay-admin",
    `projects add-iam-policy-binding acme ${mine}`,
    `secrets add-iam-policy-binding public-relay-admin ${mine}`,
    `secrets add-iam-policy-binding public-voice ${mine}`,
    `storage buckets add-iam-policy-binding gs://acme-artifacts ${mine}`,
    "storage cp gs://acme-artifacts/relay-<sha>.tar.gz",
    "compute addresses create public-relay",
    "compute instances create public-relay",
  ]);
  const { args, files } = calls.at(-1)!;
  for (const given of ["--machine-type=e2-medium", "--address=192.0.2.20", `--service-account=${account("public-relay")}`]) expect(args).toContain(given);
  const metadata = args.find((arg) => arg.startsWith("--metadata="))!;
  for (const given of ["chauffeur-relay-domain=relay.example.com", "chauffeur-relay-secret=public-relay-admin", "chauffeur-voice-secret=public-voice", "chauffeur-relay-memory=1g"]) expect(metadata).toContain(given);
  expect(files["chauffeur-relay-settings"]).toBe("MOBILE_ACCESS=everyone\nMOBILE_GOOGLE_CLIENT_ID=public.apps.googleusercontent.com\nRELAY_VOICE_PER_DAY=300\n");
  // Not a call names the first, but by what both share.
  expect(JSON.stringify(calls.map((call) => call.args))).not.toMatch(/team|192\.0\.2\.10/);
}, 30_000);

for (const [mistake, env, why] of [
  ["the first one's operator secret", { ...second, RELAY_ADMIN_SECRET: "team-relay-admin" }, "Another machine reads the secret team-relay-admin"],
  ["the first one's dictation key", { ...second, RELAY_VOICE_SECRET: "team-voice" }, "Another machine reads the secret team-voice"],
  ["a dictation key that does not exist", { ...second, RELAY_VOICE_SECRET: "forgotten" }, "The secret forgotten (RELAY_VOICE_SECRET) does not exist"],
  ["the first one's machine", { GCP_INSTANCE: "team-relay" }, "The machine team-relay already exists: nothing was changed"],
] as const) {
  test(`nothing is made nor changed with ${mistake}`, async () => {
    const { code, said, changes } = await run("gcp.sh", ["relay.example.com"], { ...env, ...settings });
    expect(said).toContain(why);
    expect({ code, changes }).toEqual({ code: 1, changes: [] });
  }, 30_000);
}

test("the dictation key given to the second relay is its own, and the first's is refused", async () => {
  const both = () => { const state = project(); state.instances["public-relay"] = machine("public-relay", "relay.example.com", ""); return state; };
  const given = await run("configure-voice.sh", ["--existing-secret"], second, both());
  expect(given.code, given.said).toBe(0);
  expect(given.changes).toEqual([`secrets add-iam-policy-binding public-voice --member=serviceAccount:${account("public-relay")}`, "compute instances add-metadata public-relay"]);
  for (const secret of ["team-voice", undefined]) {
    const state = both();
    // The name it takes when none is given is the first's.
    state.secrets["chauffeur-mistral-api-key"] = [account("team-relay")];
    const refused = await run("configure-voice.sh", ["--existing-secret"], { GCP_INSTANCE: "public-relay", ...(secret && { RELAY_VOICE_SECRET: secret }) }, state);
    expect(refused).toMatchObject({ code: 1, changes: [] });
  }
}, 30_000);

const upgrade = { GCP_INSTANCE: "public-relay", RELAY_DOMAIN: "relay.example.com", RELAY_ADMIN_SECRET: "public-relay-admin", RELAY_VOICE_SECRET: "public-voice", EXPECTED_RELAY_SHA256: "1".repeat(64) };
const upgraded = () => { const state = project(); state.instances["public-relay"] = machine("public-relay", "relay.example.com", "public-voice"); return state; };

test("an upgrade of the second relay swaps its files and no other's", async () => {
  const { code, said, calls, changes } = await run("rollout-voice.sh", [], upgrade, upgraded());
  expect(code, said).toBe(0);
  expect(changes).toEqual(["storage cp gs://acme-artifacts/relay-<sha>.tar.gz", "compute ssh public-relay", "compute instances add-metadata public-relay", "compute ssh public-relay"]);
  expect(calls[1]!.args.at(-1)).toMatch(/^--command=sudo bash -s -- apply acme gs:\/\/acme-artifacts\/relay-[0-9a-f]{64}\.tar\.gz [0-9a-f]{64} voice-\S+ public-voice$/);
  expect(JSON.stringify(calls.map((call) => call.args))).not.toMatch(/team|192\.0\.2\.10/);
}, 30_000);

for (const [name, value] of [["GCP_INSTANCE", "team-relay"], ["RELAY_DOMAIN", "192.0.2.10"], ["RELAY_ADMIN_SECRET", "team-relay-admin"], ["RELAY_VOICE_SECRET", "team-voice"], ["EXPECTED_RELAY_SHA256", "2".repeat(64)]] as const) {
  test(`an upgrade stops before anything when ${name} is not that machine's`, async () => {
    const { code, changes } = await run("rollout-voice.sh", [], { ...upgrade, [name]: value }, upgraded());
    expect({ code, changes }).toEqual({ code: 1, changes: [] });
  }, 30_000);
}

test("every setting the relay reads is still there once its machine has started again", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const startup = await readFile(deploy("startup.sh"), "utf8");
  const names = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].flatMap((found) => found[1]!.split("|"));
  const read = new Set([...names(main, /process\.env\.([A-Z_0-9]+)/g), ...names(main, /limit\("([A-Z_0-9]+)"/g)]);
  expect(read.size).toBeGreaterThan(20);
  const there = new Set([
    // Written at each start, given by the service, or kept as the operator left it in the file.
    ...names(startup, /([A-Z_0-9]+)=(?:%s|8080|127\.0\.0\.1)/g),
    ...names(startup, /--env ([A-Z_0-9]+)=/g),
    ...names(startup, /^ {4}([A-Z_0-9|]+)\)/gm),
  ]);
  expect([...read].filter((name) => !there.has(name))).toEqual([]);
});
