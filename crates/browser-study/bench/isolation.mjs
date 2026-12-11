// Isolation between two agents sharing one browser: `node isolation.mjs [out.json]`.
// For option 1 with and without --isolated, and option 2's prototype: agent 1 logs in (HttpOnly
// cookie, script cookie, localStorage) in a tab of its own; agent 2 must see none of it, nor the
// tab; then agent 1's page crashes and its MCP server is killed, and agent 2 must keep working.
import { writeFileSync } from "node:fs";
import { startSite } from "./site.mjs";
import { login } from "./run.mjs";
import { startSetup, connectAgent, call, startSampler, cleanUp, sleep } from "./lib.mjs";

const SETUPS = [
  { name: "B (option 1, --cdp-endpoint, default context)", setup: "B", isolated: false },
  { name: "B (option 1, --cdp-endpoint --isolated)", setup: "B", isolated: true },
  { name: "C (option 2 prototype)", setup: "C" },
  { name: "D (shared Playwright)", setup: "D" },
  { name: "M (shared Playwright, playwright-mcp's tools)", setup: "M" },
];

const result = (text) => JSON.parse(JSON.parse(text.split("### Result\n")[1].split("\n")[0]));
const READ = "async () => JSON.stringify({ server: await (await fetch('/whoami')).text(), cookie: document.cookie, storage: localStorage.getItem('agent') })";


async function check({ name, setup, isolated }, origin) {
  const checks = {};
  const probe = async (label, fn) => {
    try {
      checks[label] = await fn();
    } catch (error) {
      checks[label] = `failed: ${error.message.split("\n").slice(0, 3).join(" ").slice(0, 200)}`;
    }
  };
  const shared = await startSetup(setup, { isolated });
  const one = await connectAgent(shared.server(1));
  const two = await connectAgent(shared.server(2));
  await login(one.client, origin, "agent1");
  await call(one.client, "browser_evaluate", { function: "() => { document.cookie = 'visible=agent1; path=/'; }" });
  await call(one.client, "browser_navigate", { url: `${origin}/app?tab=agent1-secret` });

  let seen = {};
  await call(two.client, "browser_navigate", { url: `${origin}/login` });
  seen = result(await call(two.client, "browser_evaluate", { function: READ }));
  checks["agent 2 is logged out (HttpOnly cookie)"] = seen.server === "anonymous";
  checks["agent 2 does not see agent 1's script cookie"] = !String(seen.cookie).includes("agent1");
  checks["agent 2 does not see agent 1's localStorage"] = seen.storage !== "agent1";
  await probe("agent 2 does not list agent 1's tab", async () => {
    const tabs = await call(two.client, "browser_tabs", { action: "list" });
    return !tabs.includes("agent1-secret");
  });
  // @playwright/mcp ships browser_run_code_unsafe: Playwright code with the browser at hand. An agent,
  // or a page's prompt injection, can open a browser-wide CDP session and read every context.
  await probe("agent 2's tools cannot reach agent 1's cookies through the browser", async () => {
    const { tools } = await two.client.listTools();
    if (!tools.some((t) => t.name === "browser_run_code_unsafe")) return true;
    const code = `async (page) => {
      const cdp = await page.context().browser().newBrowserCDPSession();
      const { targetInfos } = await cdp.send('Target.getTargets');
      const cookies = [];
      for (const id of new Set(targetInfos.map((t) => t.browserContextId))) {
        const found = await cdp.send('Storage.getCookies', { browserContextId: id });
        cookies.push(...found.cookies.map((c) => c.name + '=' + c.value));
      }
      return cookies;
    }`;
    const found = await call(two.client, "browser_run_code_unsafe", { code });
    return !found.includes("session=agent1");
  });
  await probe("agent 2's evaluate runs in its page, not in the server", async () => {
    const reach = result(
      await call(two.client, "browser_evaluate", {
        function: "() => JSON.stringify([typeof process, typeof require, typeof Bun, typeof chrome?.debugger])",
      }),
    );
    return reach.every((t) => t === "undefined");
  });

  const before = await shared.pages();
  await call(one.client, "browser_navigate", { url: "chrome://crash" }).catch(() => {});
  await probe("agent 2 keeps working after agent 1's page crashed", async () => {
    await call(two.client, "browser_navigate", { url: `${origin}/heavy?seed=9` });
    return (await call(two.client, "browser_snapshot")).includes("Load more");
  });

  process.kill(one.pid, "SIGKILL");
  await sleep(3000);
  await probe("agent 2 keeps working after agent 1's MCP server was killed", async () => {
    await call(two.client, "browser_navigate", { url: `${origin}/app` });
    return (await call(two.client, "browser_snapshot")).includes("Signed in as");
  });
  const after = await shared.pages();
  checks["agent 1's pages are closed once its server is gone"] = !after.some((u) => u.includes("agent1-secret"));

  await two.client.close();
  await shared.stop();
  return { name, checks, seenByAgent2: seen, pagesBefore: before.length, pagesAfterKill: after.length };
}

const sampler = startSampler(5000);
const { server: site, origin } = await startSite();
const results = [];
try {
  for (const setup of SETUPS) {
    try {
      results.push(await check(setup, origin));
    } catch (error) {
      results.push({ name: setup.name, error: error.message.slice(0, 300) });
    }
  }
} finally {
  site.close();
  sampler.stop();
  await cleanUp(sampler);
}
const out = process.argv[2];
if (out) writeFileSync(out, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
process.exit(0);
