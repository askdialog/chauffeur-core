// The field's slow growth: an agent left on a talkative dev page (200 console lines and 10
// requests a second, as a dev server's HMR and polling do), taking a snapshot every 10 s.
// `node chatty.mjs <A|B|C|D> [minutes] [out.json]`.
import { writeFileSync } from "node:fs";
import { startSite } from "./site.mjs";
import { startSetup, connectAgent, call, startSampler, cleanUp, sleep } from "./lib.mjs";

const [setup, minutes = "5", out] = process.argv.slice(2);
const sampler = startSampler(2000);
const { server: site, origin } = await startSite();
const series = [];
try {
  const shared = await startSetup(setup);
  const { client } = await connectAgent(shared.server(0));
  await call(client, "browser_navigate", { url: `${origin}/chatty` });
  const started = performance.now();
  while (performance.now() - started < Number(minutes) * 60_000) {
    await sleep(10_000);
    await call(client, "browser_snapshot");
    const last = sampler.samples.at(-1);
    const server = Object.entries(last.byKind).filter(([k]) => k.startsWith("node") || k.startsWith("prototype") || k.startsWith("shared")).reduce((a, [, v]) => a + v, 0);
    series.push({ s: Math.round((performance.now() - started) / 1000), serverMb: Math.round(server), totalMb: Math.round(last.totalMb) });
  }
  await client.close();
  await shared.stop();
} finally {
  site.close();
  sampler.stop();
  await cleanUp(sampler);
}
const json = JSON.stringify({ setup, minutes: Number(minutes), series }, null, 2);
if (out) writeFileSync(out, json);
console.log(json);
process.exit(0);
