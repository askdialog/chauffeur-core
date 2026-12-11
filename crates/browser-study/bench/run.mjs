// One measured run: `node run.mjs <A|B|C|D> <agents> [out.json]`.
// N scripted agents start together, each logs into the local site then goes through public heavy
// pages and the local heavy page as an agent doing QA would (navigate, snapshot, scroll, click,
// type, screenshot). Then: idle with every context open (steady), close agent 1 (released?).
import { writeFileSync } from "node:fs";
import { startSite } from "./site.mjs";
import { startSetup, connectAgent, call, refOf, startSampler, cleanUp, sleep } from "./lib.mjs";

export const PUBLIC_PAGES = [
  "https://en.wikipedia.org/wiki/World_War_II",
  "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array",
  "https://github.com/microsoft/playwright",
  "https://www.theverge.com/",
  "https://react.dev/learn",
  "https://www.bbc.com/news",
];

const SCROLL = "() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; }";

export async function login(client, origin, name) {
  await call(client, "browser_navigate", { url: `${origin}/login` });
  await call(client, "browser_type", { target: refOf(await call(client, "browser_snapshot"), /textbox "User"/), text: name });
  await call(client, "browser_click", {
    target: refOf(await call(client, "browser_snapshot"), /button "Sign in"/),
    element: "Sign in",
  });
}

async function scenario(client, origin, name) {
  const failures = [];
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${what}: ${error.message.slice(0, 200)}`);
    }
  };
  for (const [i, url] of PUBLIC_PAGES.entries()) {
    await attempt(url, async () => {
      await call(client, "browser_navigate", { url });
      await call(client, "browser_evaluate", { function: SCROLL });
      await call(client, "browser_snapshot");
      if (i % 2 === 0) await call(client, "browser_take_screenshot", { scale: "css" });
    });
    if (i === 2 || i === 5) {
      await attempt(`heavy ${i}`, async () => {
        await call(client, "browser_navigate", { url: `${origin}/heavy?seed=${i}` });
        await call(client, "browser_click", {
          target: refOf(await call(client, "browser_snapshot"), /button "Load more"/),
          element: "Load more",
        });
      });
    }
  }
  // A step that failed earlier can leave a navigation in flight: one retry, and a failure is a
  // failed step of the run rather than the end of it.
  let seen = "";
  for (let tries = 0; tries < 2 && !seen; tries++) {
    await attempt(`final check, try ${tries + 1}`, async () => {
      await call(client, "browser_navigate", { url: `${origin}/app` });
      seen = await call(client, "browser_evaluate", {
        function: "async () => [await (await fetch('/whoami')).text(), localStorage.getItem('agent')].join('|')",
      });
    });
  }
  if (!seen.includes(`${name}|${name}`)) failures.push(`login not kept: ${seen.slice(0, 120)}`);
  return failures;
}

export async function measure(setup, agents) {
  const sampler = startSampler();
  const { server: site, origin } = await startSite();
  const result = { setup, agents, metric: process.env.STUDY_METRIC ?? "rss", at: new Date().toISOString() };
  try {
    const shared = await startSetup(setup);
    result.sharedStartupMs = Math.round(shared.startupMs);
    if (shared.runtime) result.runtime = shared.runtime;
    const runs = await Promise.all(
      Array.from({ length: agents }, async (_, i) => {
        const started = performance.now();
        const { client } = await connectAgent(shared.server(i));
        await login(client, origin, `agent${i + 1}`);
        const startupMs = performance.now() - started;
        const failures = await scenario(client, origin, `agent${i + 1}`);
        return { client, startupMs: Math.round(startupMs), scenarioMs: Math.round(performance.now() - started), failures };
      }),
    );
    result.agentsDetail = runs.map(({ startupMs, scenarioMs, failures }) => ({ startupMs, scenarioMs, failures }));
    await sleep(5000);
    result.steady = sampler.mean(performance.now() - 3000);
    await runs[0].client.close();
    await sleep(8000);
    result.afterClosingOne = sampler.mean(performance.now() - 3000);
    for (const run of runs.slice(1)) await run.client.close();
    await shared.stop();
    await sleep(1000);
    sampler.stop();
    result.peak = sampler.peak();
    result.cpu = sampler.cpu();
    result.leftover = sampler.alive().length;
  } finally {
    site.close();
    await cleanUp(sampler);
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [setup, agents, out] = process.argv.slice(2);
  const result = await measure(setup, Number(agents ?? 2));
  const json = JSON.stringify(result, null, 2);
  if (out) writeFileSync(out, json);
  console.log(json);
  process.exit(0);
}
