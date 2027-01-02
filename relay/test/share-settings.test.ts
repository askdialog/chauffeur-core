import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const deploy = readFileSync(new URL("../../crates/chauffeur-design-share/deploy/gcp.sh", import.meta.url), "utf8");
const startup = readFileSync(new URL("../deploy/startup.sh", import.meta.url), "utf8");

test("optional share settings reach the existing container and leave the relay's limits independent", () => {
  for (const setting of ["CONTACT", "TERMS_URL", "PRIVACY_URL", "GOOGLE_PUBLIC_CLIENT_ID", "OUTSIDE_STORAGE_MB", "OUTSIDE_INVITATIONS_PER_DAY"]) {
    const key = "chauffeur-share-" + setting.toLowerCase().replaceAll("_", "-");
    expect(deploy).toContain(`SHARE_${setting}:${key.slice("chauffeur-share-".length)}`);
    expect(startup.includes("instance/attributes/" + key)).toBe(true);
    expect(startup.includes("SHARE_" + setting + "=")).toBe(true);
  }
  expect(startup).toMatch(/--name chauffeur-design-share .*--memory 768m --cpus 0\.5 /);
  expect(startup).toMatch(/--name chauffeur-relay .*--memory \$relay_memory --cpus \$relay_cpus /);
  for (const name of ["chauffeur-design-share", "chauffeur-relay"]) expect(startup).toMatch(new RegExp(`--name ${name} .*--ulimit nofile=65536:65536 `));
});

test("shared hosts keep connection and header limits with time for uploads", () => {
  expect(startup).not.toContain('if [[ -z "$share_image" ]]; then');
  expect(startup).toContain("ct count over 500");
  expect(startup).toContain("read_header 10s");
  expect(startup).toContain("body_timeout=15m");
});

test("every share socket uses a small read buffer", () => {
  for (const file of ["lib", "workspace"]) {
    const source = readFileSync(new URL("../../crates/chauffeur-design-share/src/" + file + ".rs", import.meta.url), "utf8");
    const sockets = source.split(".on_upgrade(");
    expect(sockets.length).toBeGreaterThan(1);
    for (const socket of sockets.slice(0, -1)) expect(socket).toContain(".read_buffer_size(4 * 1024)");
  }
});
