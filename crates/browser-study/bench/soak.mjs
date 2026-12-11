// Does the MCP server's memory grow with use? `node soak.mjs <A|B|C|D> [iterations] [out.json]`.
// One agent loops over the local heavy page (navigate, snapshot, click, evaluate) with a public
// page and a screenshot every fifth turn; the tree is sampled after each turn.
import { writeFileSync } from "node:fs";
import { startSite } from "./site.mjs";
import { PUBLIC_PAGES, login } from "./run.mjs";
import { startSetup, connectAgent, call, refOf, startSampler, cleanUp } from "./lib.mjs";

const [setup, iterations = "60", out] = process.argv.slice(2);
const sampler = startSampler(1000);
const { server: site, origin } = await startSite();
const series = [];
let calls = 0;
const tool = async (client, name, args) => {
  calls++;
  return call(client, name, args);
};
try {
  const shared = await startSetup(setup);
  const { client } = await connectAgent(shared.server(0));
  await login(client, origin, "soak");
  for (let i = 0; i < Number(iterations); i++) {
    try {
      if (i % 5 === 4) {
        await tool(client, "browser_navigate", { url: PUBLIC_PAGES[(i / 5) % PUBLIC_PAGES.length | 0] });
        await tool(client, "browser_take_screenshot", { scale: "css" });
      }
      await tool(client, "browser_navigate", { url: `${origin}/heavy?seed=${i}` });
      const snapshot = await tool(client, "browser_snapshot");
      await tool(client, "browser_click", { target: refOf(snapshot, /button "Load more"/), element: "Load more" });
      await tool(client, "browser_evaluate", { function: "() => document.querySelectorAll('tr').length" });
    } catch (error) {
      console.error(`turn ${i}: ${error.message.slice(0, 160)}`);
    }
    const last = sampler.samples.at(-1);
    series.push({ turn: i + 1, calls, totalMb: Math.round(last.totalMb), byKind: Object.fromEntries(Object.entries(last.byKind).map(([k, v]) => [k, Math.round(v)])) });
  }
  await client.close();
  await shared.stop();
} finally {
  site.close();
  sampler.stop();
  await cleanUp(sampler);
}
const json = JSON.stringify({ setup, iterations: Number(iterations), series }, null, 2);
if (out) writeFileSync(out, json);
console.log(json);
process.exit(0);
