import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const managed of [false, true]) {
  test(`the ${managed ? "managed" : "personal"} host releases its port when its daemon pipe closes`, async () => {
    const home = await mkdtemp(join(tmpdir(), "mobile-host-"));
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port!;
    await reservation.stop(true);
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/host.ts"), "--daemon"], {
      env: { ...process.env, CHAUFFEUR_HOME: home, CHAUFFEUR_PAIRING_PAGE_PORT: String(port) },
      stdin: "pipe", stdout: "pipe",
    });
    try {
      child.stdin.write(JSON.stringify({
        managed, relay: "ws://127.0.0.1:12345", controlToken: "a".repeat(64),
        adminToken: "b".repeat(64), credential: "one.two.three",
      }) + "\n");
      await child.stdin.flush();
      const reader = child.stdout.getReader();
      let output = "";
      while (!output.includes("listening")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("host stopped before listening");
        output += new TextDecoder().decode(value);
      }
      expect(child.exitCode).toBeNull();
      await child.stdin.end();
      expect(await Promise.race([child.exited, Bun.sleep(1500)])).toBe(0);
    } finally {
      child.kill();
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  });
}
