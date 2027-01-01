import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const deploy = readFileSync(new URL("../../crates/chauffeur-design-share/deploy/gcp.sh", import.meta.url), "utf8");
const startup = readFileSync(new URL("../deploy/startup.sh", import.meta.url), "utf8");

test("optional share settings reach the existing container and leave the relay's limits independent", () => {
  for (const setting of ["CONTACT", "TERMS_URL", "PRIVACY_URL", "GOOGLE_PUBLIC_CLIENT_ID", "OUTSIDE_STORAGE_MB", "OUTSIDE_INVITATIONS_PER_DAY"]) {
    const key = "chauffeur-share-" + setting.toLowerCase().replaceAll("_", "-");
    expect(deploy.includes("SHARE_" + setting)).toBe(true);
    expect(deploy.includes(key + "=")).toBe(true);
    expect(startup.includes("instance/attributes/" + key)).toBe(true);
    expect(startup.includes("SHARE_" + setting + "=")).toBe(true);
  }
  expect(startup).toMatch(/--name chauffeur-design-share .*--memory 384m --cpus 0\.5 /);
  expect(startup).toMatch(/--name chauffeur-relay .*--memory \$relay_memory --cpus \$relay_cpus /);
});
