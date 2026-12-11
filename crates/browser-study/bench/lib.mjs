// Shared pieces of the study's scripts: the three setups, an MCP client per agent, and a
// sampler of the process tree under this script.
import { spawn, execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { connect } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CHROME = process.env.STUDY_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PLAYWRIGHT_MCP = join(here, "node_modules/@playwright/mcp/cli.js");
const PROTOTYPE = join(here, "../../../target/release/chauffeur-browser-study");
const SHARED_PLAYWRIGHT = join(here, "shared-playwright.mjs");
const SHARED_PLAYWRIGHT_MCP = join(here, "shared-playwright-mcp.mjs");
/** The runtime of setup D's server: node by default, STUDY_RUNTIME=bun for the sidecar's. */
const RUNTIME = process.env.STUDY_RUNTIME === "bun" ? "bun" : process.execPath;
// The same flags as CHROME_FLAGS in src/main.rs, so options 1 and 2 run the same browser.
export const CHROME_FLAGS = [
  "--headless",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-field-trial-config",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-back-forward-cache",
  "--disable-breakpad",
  "--disable-component-extensions-with-background-pages",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-hang-monitor",
  "--disable-renderer-backgrounding",
  "--disable-sync",
  "--disable-features=OptimizationHints,MediaRouter,PaintHolding,LensOverlay,AimEnabled",
  "--metrics-recording-only",
  "--mute-audio",
  "--password-store=basic",
  "--use-mock-keychain",
  "--no-service-autorun",
  "--hide-scrollbars",
  "--remote-debugging-port=0",
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const scratch = mkdtempSync(join(tmpdir(), "browser-study-"));

function untilLine(stream, prefix) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: stream });
    lines.on("line", (line) => line.startsWith(prefix) && resolve(line.slice(prefix.length).trim()));
    lines.on("close", () => reject(new Error(`exited before printing "${prefix}"`)));
  });
}

/**
 * Starts what a setup shares between agents and returns how to start one agent's MCP server.
 * A: nothing shared, each agent's @playwright/mcp launches its own Chrome (today).
 * B: one Chrome, each agent's @playwright/mcp attaches over CDP (option 1); `isolated: false`
 *    is the default context mode, kept only to show the leak.
 * C: the prototype owns one Chrome, each agent gets a stdio shim to it (option 2).
 * D: one Playwright process (shared-playwright.mjs) owns one Chrome over a pipe, a context per
 *    agent; each agent gets the same stdio shim as C.
 * M: "D-mcp", D's process serving @playwright/mcp's own tools on each chat's context.
 */
/** Every page of a shared browser, across contexts, from its DevTools HTTP endpoint. */
async function devtoolsPages(endpoint) {
  const http = endpoint.replace(/^ws:\/\/([^/]+)\/.*$/, "http://$1");
  const targets = await (await fetch(`${http}/json/list`)).json();
  return targets.filter((t) => t.type === "page").map((t) => t.url);
}

export async function startSetup(setup, { isolated = true } = {}) {
  const started = performance.now();
  const outDir = (i) => join(scratch, `${setup}-agent-${i}`);
  if (setup === "A") {
    return {
      startupMs: 0,
      server: (i) => ({
        command: process.execPath,
        args: [PLAYWRIGHT_MCP, "--headless", "--isolated", "--browser", "chrome", "--output-dir", outDir(i)],
        cwd: scratch,
      }),
      stop: async () => {},
    };
  }
  if (setup === "B") {
    const profile = mkdtempSync(join(scratch, "shared-chrome-profile-"));
    const chrome = spawn(CHROME, [...CHROME_FLAGS, `--user-data-dir=${profile}`, "about:blank"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const endpoint = await untilLine(chrome.stderr, "DevTools listening on ");
    chrome.stderr.resume();
    return {
      startupMs: performance.now() - started,
      endpoint,
      pages: () => devtoolsPages(endpoint),
      server: (i) => ({
        command: process.execPath,
        args: [PLAYWRIGHT_MCP, "--cdp-endpoint", endpoint, ...(isolated ? ["--isolated"] : []), "--output-dir", outDir(i)],
        cwd: scratch,
      }),
      stop: async () => {
        chrome.kill("SIGTERM");
        await sleep(500);
        rmSync(profile, { recursive: true, force: true });
      },
    };
  }
  if (setup === "C") {
    const socket = join(scratch, "browser.sock");
    const broker = spawn(PROTOTYPE, ["serve", "--socket", socket, "--chrome", CHROME], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const endpoint = await untilLine(broker.stderr, "ready ");
    broker.stderr.on("data", (d) => process.env.STUDY_VERBOSE && process.stderr.write(d));
    return {
      startupMs: performance.now() - started,
      endpoint,
      pages: () => devtoolsPages(endpoint),
      server: () => ({ command: PROTOTYPE, args: ["mcp", "--socket", socket], cwd: scratch }),
      stop: async () => {
        broker.kill("SIGTERM");
        await sleep(500);
      },
    };
  }
  if (setup === "D" || setup === "M") {
    const socket = join(scratch, "playwright.sock");
    const server = spawn(RUNTIME, [setup === "D" ? SHARED_PLAYWRIGHT : SHARED_PLAYWRIGHT_MCP, "--socket", socket, "--chrome", CHROME], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const runtime = await untilLine(server.stderr, "ready ");
    server.stderr.on("data", (d) => process.env.STUDY_VERBOSE && process.stderr.write(d));
    return {
      startupMs: performance.now() - started,
      runtime,
      pages: () =>
        new Promise((resolve, reject) => {
          let data = "";
          connect(`${socket}.admin`)
            .on("data", (d) => (data += d))
            .on("end", () => resolve(JSON.parse(data)))
            .on("error", reject);
        }),
      server: () => ({ command: PROTOTYPE, args: ["mcp", "--socket", socket], cwd: scratch }),
      stop: async () => {
        server.kill("SIGTERM");
        await sleep(1000);
      },
    };
  }
  throw new Error(`unknown setup ${setup}: use A, B, C, D or M`);
}

export async function connectAgent(spec) {
  const transport = new StdioClientTransport({ ...spec, stderr: "ignore" });
  const client = new Client({ name: "browser-study", version: "0" });
  await client.connect(transport);
  return { client, pid: transport.pid };
}

/** Calls a tool and returns its text; throws when the tool reports an error. */
export async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (result.isError) throw new Error(`${name}: ${text.slice(0, 300)}`);
  return text;
}

/** The ref of the first snapshot line matching `pattern`, in either implementation's format. */
export function refOf(snapshot, pattern) {
  const line = snapshot.split("\n").find((l) => pattern.test(l) && /\[ref=/.test(l));
  if (!line) throw new Error(`no element matches ${pattern}`);
  return line.match(/\[ref=([^\]]+)\]/)[1];
}

function seconds(time) {
  return time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

/**
 * With STUDY_METRIC=footprint, memory is each process's physical footprint as top reports it
 * (what Activity Monitor shows: compressed and swapped pages included) instead of RSS, which
 * macOS shrinks under memory pressure. top takes about a second, so it runs beside the sampler.
 */
const FOOTPRINT = process.env.STUDY_METRIC === "footprint";
const UNITS = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 };
async function footprints() {
  const { stdout } = await promisify(execFile)("top", ["-l", "1", "-stats", "pid,mem"], { maxBuffer: 1 << 24 });
  const map = new Map();
  for (const line of stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+([\d.]+)([BKMG])[+-]?$/);
    if (m) map.set(Number(m[1]), Number(m[2]) * UNITS[m[3]]);
  }
  return map;
}

export function kindOf(command) {
  if (command.includes("shared-playwright")) return "shared playwright server";
  if (command.includes("chauffeur-browser-study serve")) return "prototype broker";
  if (command.includes("chauffeur-browser-study mcp")) return "prototype shim";
  if (command.includes("playwright") && /\bnode\b/.test(command)) return "node playwright-mcp";
  if (command.includes("--type=renderer")) return "chrome renderer";
  if (command.includes("--type=gpu-process")) return "chrome gpu";
  if (command.includes("network.mojom.NetworkService")) return "chrome network";
  if (command.includes("--type=")) return "chrome other helper";
  if (command.includes("crashpad")) return "chrome other helper";
  if (command.includes("Chrome") || command.includes("chrom")) return "chrome browser";
  return "other";
}

/** Every process under this script (itself excluded), sampled every `everyMs`. */
export function startSampler(everyMs = 500) {
  const samples = [];
  const cpu = new Map();
  let footprint = new Map();
  let reading = false;
  const tick = () => {
    if (FOOTPRINT && !reading) {
      reading = true;
      footprints()
        .then((f) => (footprint = f))
        // A failed read keeps the previous one: top is sometimes killed under memory pressure.
        .catch(() => {})
        .finally(() => (reading = false));
    }
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,command="], { encoding: "utf8" });
    const all = out.trim().split("\n").map((line) => {
      const [, pid, ppid, rss, time, command] = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      const rssMb = FOOTPRINT ? (footprint.get(+pid) ?? +rss / 1024) : +rss / 1024;
      return { pid: +pid, ppid: +ppid, rssMb, cpuS: seconds(time), command };
    });
    const tree = new Set([process.pid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of all) if (!tree.has(p.pid) && tree.has(p.ppid)) (tree.add(p.pid), (grew = true));
    }
    // ps is this sampler, GoogleUpdater a wake-up branded Chrome starts now and then: neither is an agent's cost.
    const procs = all.filter((p) => p.pid !== process.pid && tree.has(p.pid) && !/^(\/bin\/)?ps /.test(p.command) && !p.command.includes("GoogleUpdater"));
    const byKind = {};
    for (const p of procs) {
      const kind = kindOf(p.command);
      if (kind === "other" && process.env.STUDY_DEBUG) console.error("other:", p.pid, p.ppid, p.command.slice(0, 160));
      byKind[kind] = (byKind[kind] ?? 0) + p.rssMb;
      const seen = cpu.get(p.pid);
      cpu.set(p.pid, { kind, cpuS: Math.max(seen?.cpuS ?? 0, p.cpuS) });
    }
    samples.push({ t: performance.now(), totalMb: procs.reduce((s, p) => s + p.rssMb, 0), byKind, count: procs.length });
  };
  tick();
  const timer = setInterval(tick, everyMs);
  return {
    samples,
    mark: () => performance.now(),
    stop() {
      clearInterval(timer);
      tick();
    },
    /** Mean of the samples taken in [from, to]. */
    mean(from, to = performance.now()) {
      const window = samples.filter((s) => s.t >= from && s.t <= to);
      const kinds = {};
      for (const s of window) for (const [k, v] of Object.entries(s.byKind)) kinds[k] = (kinds[k] ?? 0) + v / window.length;
      return { totalMb: window.reduce((a, s) => a + s.totalMb / window.length, 0), byKind: kinds };
    },
    peak() {
      const kinds = {};
      for (const s of samples) for (const [k, v] of Object.entries(s.byKind)) kinds[k] = Math.max(kinds[k] ?? 0, v);
      const top = samples.reduce((a, s) => (s.totalMb > a.totalMb ? s : a), samples[0]);
      return { totalMb: top.totalMb, byKind: kinds, processes: Math.max(...samples.map((s) => s.count)) };
    },
    cpu() {
      const kinds = {};
      for (const { kind, cpuS } of cpu.values()) kinds[kind] = (kinds[kind] ?? 0) + cpuS;
      return { totalS: Object.values(kinds).reduce((a, b) => a + b, 0), byKind: kinds };
    },
    /** Pids still alive under this script, to kill at the end. */
    alive() {
      const out = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
      const pairs = out
        .trim()
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter(([, , comm]) => !/(^|\/)ps$/.test(comm))
        .map(([pid, ppid]) => [Number(pid), Number(ppid)]);
      const tree = new Set([process.pid]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [pid, ppid] of pairs) if (!tree.has(pid) && tree.has(ppid)) (tree.add(pid), (grew = true));
      }
      tree.delete(process.pid);
      return [...tree];
    },
  };
}

/** Kills whatever this script started and is still running, then removes the scratch folder. */
export async function cleanUp(sampler) {
  for (const pid of sampler.alive()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await sleep(300);
  rmSync(scratch, { recursive: true, force: true });
}
