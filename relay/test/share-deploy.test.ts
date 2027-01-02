// Deploying the share service, and going back from it, with a gcloud and a machine of our own. The
// machine runs what relay/deploy/startup.sh decides; nothing reaches Google.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const service = join(root, "crates/chauffeur-design-share");
const registry = "europe-west1-docker.pkg.dev/acme/chauffeur/design-share";
const [failing, earlier] = ["f", "e"].map((digit) => `${registry}@sha256:${digit.repeat(64)}`) as [string, string];
const client = (n: number) => `${n}-a.apps.googleusercontent.com`;

/** What a deployment may leave out: its name on the VM, what is in place, another value. */
const settings: Record<string, [name: string, inPlace: string, other: string]> = {
  SHARE_WORKSPACE_HOST: ["workspace-domain", "share.example.com", "work.example.com"],
  SHARE_REDIRECT_HOST: ["redirect-domain", "old.example.org", "older.example.org"],
  SHARE_COOKIE_DOMAIN: ["cookie-domain", "example.com", "example.com"],
  SHARE_DOMAIN: ["member-domain", "example.com", "other.example"],
  SHARE_SITE_URL: ["site-url", "https://site.example.com", "https://site.example.com/new"],
  SHARE_MAIL_ROLE_ARN: ["mail-role-arn", "arn:aws:iam::123456789012:role/share-mail", "arn:aws:iam::123456789012:role/other"],
  SHARE_MAIL_FROM: ["mail-from", "share@example.com", "other@example.com"],
  SHARE_MAIL_FROM_NAME: ["mail-from-name", "The team's shares", "Shares"],
  SHARE_GOOGLE_PUBLIC_CLIENT_ID: ["google-public-client-id", client(3), client(4)],
  SHARE_OUTSIDE_STORAGE_MB: ["outside-storage-mb", "5000", "6000"],
  SHARE_OUTSIDE_INVITATIONS_PER_DAY: ["outside-invitations-per-day", "20", "0"],
  SHARE_CONTACT: ["contact", "abuse@example.com", "help@example.com"],
  SHARE_TERMS_URL: ["terms-url", "https://site.example.com/terms", "https://site.example.com/rules"],
  SHARE_PRIVACY_URL: ["privacy-url", "https://site.example.com/privacy", "https://site.example.com/data"],
};

const gcloud = `#!/bin/bash
echo "gcloud $*" >> "$LOG"
value() { for arg in "\${@:2}"; do [[ "$arg" != "--$1="* ]] || printf '%s' "\${arg#--$1=}"; done; }
case "$*" in
  "compute instances describe"*)
    line="" bar=""
    for key in $(value format "$@" | grep -o 'metadata\\.items\\.[a-z-]*'); do line+="$bar$(cat "$META/\${key##*.}" 2>/dev/null)"; bar="|"; done
    printf '%s\n' "$line" ;;
  "compute instances add-metadata"*) given=$(value metadata "$@"); IFS=, read -ra pairs <<< "$given"; for pair in "\${pairs[@]}"; do printf '%s' "\${pair#*=}" > "$META/\${pair%%=*}"; done ;;
  "compute instances remove-metadata"*) rm "$META/$(value keys "$@")" ;;
  "compute ssh"*) PATH="$VM:$PATH" bash -c "$(value command "$@")" ;;
  "secrets versions add"*) cat > "$META/../key" ;;
  "artifacts docker images describe"*) echo "sha256:$(printf 'f%.0s' {1..64})" ;;
esac
`;
const machine: Record<string, string> = {
  sudo: 'exec "$@"',
  systemctl: 'echo "systemctl $*" >> "$LOG"',
  // The earlier image's program does not name the table.
  docker: 'echo "docker $*" >> "$LOG"; [[ "$*" != *"grep -c"* ]] || { echo 0; exit 1; }',
  curl: 'name=${@: -1}; cat "$META/${name##*/}" 2>/dev/null || exit 22',
  google_metadata_script_runner: 'number=$(ls "$RUNS" | wc -l); mkdir "$RUNS/$((number))"; cp "$META/../key" "$RUNS/$((number))/key"; OUT="$RUNS/$((number))/caddy" bash "$STARTUP"',
};

/** What startup.sh makes of the metadata: its checks, then the sites Caddy serves the shares on. */
async function startup() {
  const script = await readFile(join(root, "relay/deploy/startup.sh"), "utf8");
  const between = (from: string, to: string) => script.slice(script.indexOf(from), script.indexOf(to));
  return `${between("#!", "export DEBIAN_FRONTEND")}caddyfile=$OUT\n${between("if [[ -n \"$share_image\" ]]; then\n  # Its own names", "# Caddy serves the relay again now")}`;
}

const folders: string[] = [];
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });

async function project() {
  const folder = await mkdtemp(join(tmpdir(), "chauffeur-share-"));
  folders.push(folder);
  const at = (name: string) => join(folder, name);
  for (const name of ["bin", "vm", "metadata", "runs"]) await mkdir(at(name));
  const program = async (path: string, text: string) => { await writeFile(path, text); await chmod(path, 0o700); };
  await program(at("bin/gcloud"), gcloud);
  await program(at("bin/curl"), "#!/bin/bash\necho 203.0.113.7");
  for (const [name, text] of Object.entries(machine)) await program(at(`vm/${name}`), `#!/bin/bash\n${text}`);
  await program(at("vm/sqlite3"), `#!${process.execPath}\nconst { Database } = require("bun:sqlite"); const [, , file, sql] = process.argv; if (file !== "/var/lib/chauffeur-design-share/shares.sqlite") throw new Error(file); for (const row of new Database(process.env.DATABASE).query(sql).all()) console.log(Object.values(row).join("|"));`);
  // The sources, with the page built.
  await mkdir(at("source/app/dist-share"), { recursive: true });
  await writeFile(at("source/app/dist-share/index.html"), "");
  for (const name of [".git", "Cargo.lock", "Cargo.toml", "crates", "relay", "scripts"]) await symlink(join(root, name), at(`source/${name}`));
  await writeFile(at("startup.sh"), await startup());
  await writeFile(at("key"), "1".repeat(64));
  await writeFile(at("log"), "");
  for (const [key, value] of Object.entries({
    "project-id": "acme", "chauffeur-relay-domain": "relay.example.com", "chauffeur-relay-secret": "relay-admin", "chauffeur-relay-artifact": "gs://acme/relay.tar.gz", "chauffeur-relay-sha256": "1".repeat(64),
    "chauffeur-share-image": failing, "chauffeur-share-domain": "design.example.com", "chauffeur-share-daemon-client-id": client(1), "chauffeur-share-web-client-id": client(2), "chauffeur-share-session-secret": "chauffeur-share-session-key",
    ...Object.fromEntries(Object.values(settings).map(([name, inPlace]) => [`chauffeur-share-${name}`, inPlace])),
  })) await writeFile(at(`metadata/${key}`), value);
  const run = async (command: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(command, {
      env: { PATH: `${at("bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: folder, TMPDIR: folder, LOG: at("log"), META: at("metadata"), VM: at("vm"), RUNS: at("runs"), STARTUP: at("startup.sh"), DATABASE: at("shares.sqlite"), ...env },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, error] = [await child.exited, await new Response(child.stdout).text(), await new Response(child.stderr).text()];
    return { code, said: out + error };
  };
  const metadata = (key: string) => readFile(at(`metadata/${key}`), "utf8");
  return { at, run, metadata, log: async () => (await readFile(at("log"), "utf8")).trim().split("\n") };
}

/** Deploys with what every deployment gives, and `given`. */
function deploy({ at, run }: Awaited<ReturnType<typeof project>>, given: Record<string, string>, host = "design.example.com") {
  const needed = { GCP_PROJECT: "acme", GCP_REGION: "europe-west1", SHARE_GOOGLE_DAEMON_CLIENT_ID: client(1), SHARE_GOOGLE_WEB_CLIENT_ID: client(2) };
  return run(["bash", at("source/crates/chauffeur-design-share/deploy/gcp.sh"), host], { ...needed, ...given });
}

test("a deployment leaves every setting it is not given, changes those it is given, and clears one only when told to", async () => {
  const vm = await project();
  const names = Object.keys(settings);
  const held = async () => Object.fromEntries(await Promise.all(names.map(async (name) => [name, await vm.metadata(`chauffeur-share-${settings[name]![0]}`)])));
  const each = (value: (name: string) => string) => Object.fromEntries(names.map((name) => [name, value(name)]));

  const silent = await deploy(vm, {});
  expect(silent.code, silent.said).toBe(0);
  expect(await held()).toEqual(each((name) => settings[name]![1]));
  expect(silent.said).not.toContain("Clearing");
  expect(silent.said).toContain(`The image in service until now. Note it: going back to it needs this name (deploy/rollback.md).\n  ${failing}\n`);
  expect(silent.said).toContain("DNS: an A record for share.example.com");

  const other = each((name) => settings[name]![2]);
  const changed = await deploy(vm, other);
  expect(changed.code, changed.said).toBe(0);
  expect(await held()).toEqual(other);

  const emptied = await deploy(vm, each(() => ""));
  expect(emptied.code, emptied.said).toBe(0);
  expect(await held()).toEqual(each(() => ""));
  for (const name of names) expect(emptied.said).toContain(`Clearing ${name}\n`);
}, 60_000);

test("a deployment that what is in place does not allow is refused before anything changes", async () => {
  const vm = await project();
  const { code, said } = await deploy(vm, {}, "design.other.test");
  expect(code).toBe(1);
  expect(said).toContain("SHARE_COOKIE_DOMAIN is a parent domain of design.other.test and share.example.com");
  expect(await vm.metadata("chauffeur-share-domain")).toBe("design.example.com");
  expect((await vm.log()).filter((line) => !line.includes("instances describe"))).toEqual([]);
}, 30_000);

test("a deployment without the page's build stops before it reaches Google", async () => {
  const vm = await project();
  await rm(vm.at("source/app/dist-share/index.html"));
  const { code, said } = await deploy(vm, {});
  expect(code).toBe(1);
  expect(said).toContain("The page is not built");
  expect(await vm.log()).toEqual([""]);
}, 30_000);

test("rollback.md is followed as it is written, and nobody else gets in before the checks", async () => {
  const { at, run, metadata, log } = await project();
  const database = new Database(at("shares.sqlite"));
  for (const file of ["mail", "moderation"]) database.exec((await readFile(join(service, `src/store/${file}.rs`), "utf8")).match(/SCHEMA: &str = "([^"]*)"/)![1]!);
  database.exec("INSERT INTO revoked_sessions VALUES ('a', 1)");

  const page = await readFile(join(service, "deploy/rollback.md"), "utf8");
  const commands = [...page.matchAll(/```sh\n([\s\S]*?)```/g)].map((block) => block[1]!);
  const script = commands.join("\n").replace("your-project", "acme").replace("your-region", "europe-west1").replace('"…/design-share@sha256:…"', `"${earlier}"`);
  expect(script).not.toContain("…");
  const { code, said } = await run(["bash", "-eu", "-c", script]);
  expect(code, said).toBe(0);
  expect(said).toContain(`${failing}\n`);
  expect(said).toContain("The name is right\n");
  expect(said).toContain("0\n1\n");

  const did = await log();
  const first = (what: string) => did.findIndex((line) => line.includes(what));
  expect(did.filter((line) => line.startsWith("systemctl"))).toEqual(["systemctl stop chauffeur-design-share"]);
  expect(first("systemctl stop")).toBeLessThan(first("snapshots create"));
  expect(first("snapshots create")).toBeLessThan(first("add-metadata"));
  expect(did.join("\n")).not.toContain("caddy");
  expect(await metadata("chauffeur-share-image")).toBe(earlier);

  // Each start of the machine: whom its two share sites let in, and with which sessions' key.
  const starts = (await readdir(at("runs"))).sort();
  const sites = await Promise.all(starts.map((start) => readFile(at(`runs/${start}/caddy`), "utf8")));
  const keys = await Promise.all(starts.map((start) => readFile(at(`runs/${start}/key`), "utf8")));
  const closed = "@others not remote_ip 203.0.113.7\n    handle @others {\n        respond \"Shared pages are closed for a few minutes\" 503\n    }\n    handle ";
  expect(sites.map((site) => site.split(closed).length - 1)).toEqual([2, 2, 0]);
  expect(keys[1]).toMatch(/^[0-9a-f]{64}\n$/);
  expect(keys.map((key) => key === keys[1])).toEqual([false, true, true]);
  const [blocked] = database.query("SELECT email, at FROM blocked_addresses").all() as { email: string; at: number }[];
  expect(blocked!.email).toBe("person@example.org");
  expect(Math.abs(blocked!.at - Date.now())).toBeLessThan(60_000);
}, 30_000);

test("a tag in place of an image's digest is refused before anything changes", async () => {
  const { at, run } = await project();
  await writeFile(at("metadata/chauffeur-share-image"), `${registry}:20270102-031200-a1b1de84`);
  const { code, said } = await run(["bash", at("startup.sh")], { OUT: at("caddy"), PATH: `${at("vm")}:/usr/bin:/bin` });
  expect({ code, said }).toMatchObject({ code: 1, said: expect.stringContaining("Nothing was changed: chauffeur-share-image is") });
});
