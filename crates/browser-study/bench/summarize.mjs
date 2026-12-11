// Turns results/*.json into the tables of the report (markdown on stdout).
import { readdirSync, readFileSync, existsSync } from "node:fs";

const dir = new URL("./results/", import.meta.url);
const load = (name) => JSON.parse(readFileSync(new URL(name, dir), "utf8"));
const runs = readdirSync(dir).filter((f) => f.startsWith("run-")).map(load);
const mb = (v) => (v === undefined ? "–" : `${(v / 1024).toFixed(2)}`);
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const both = (xs, f = mb) => `${f(avg(xs))} (${xs.map(f).join(" / ")})`;
const sumKinds = (byKind, test) => Object.entries(byKind).filter(([k]) => test(k)).reduce((a, [, v]) => a + v, 0);
const NAMES = { A: "A today: playwright-mcp + own Chrome per agent", B: "B option 1: playwright-mcp --cdp-endpoint --isolated, one Chrome", C: "C option 2: prototype, one Chrome, context per chat", D: "D shared Playwright: one Playwright process, one Chrome over a pipe, context per chat", M: "M = D serving @playwright/mcp's own tools on each chat's context" };

const lines = [];
lines.push("### Whole process tree (GB of RSS; mean, then each run)\n");
lines.push("| Setup | Agents | Peak | Steady (all contexts open) | Released by closing 1 agent | CPU time (s) | Agent startup (s) | Scenario (s) | Failed steps |");
lines.push("|---|---|---|---|---|---|---|---|---|");
for (const agents of [2, 4]) {
  for (const setup of ["A", "B", "C", "D", "M"]) {
    const rs = runs.filter((r) => r.setup === setup && r.agents === agents);
    if (!rs.length) continue;
    const sec = (v) => (v / 1000).toFixed(1);
    lines.push(
      `| ${setup} | ${agents} | ${both(rs.map((r) => r.peak.totalMb))} | ${both(rs.map((r) => r.steady.totalMb))} | ${both(rs.map((r) => r.steady.totalMb - r.afterClosingOne.totalMb))} | ${both(rs.map((r) => r.cpu.totalS), (v) => v.toFixed(0))} | ${sec(avg(rs.flatMap((r) => r.agentsDetail.map((a) => a.startupMs))))}${setup === "A" ? "" : ` + ${sec(avg(rs.map((r) => r.sharedStartupMs)))} once`} | ${sec(avg(rs.flatMap((r) => r.agentsDetail.map((a) => a.scenarioMs))))} | ${rs.reduce((a, r) => a + r.agentsDetail.reduce((b, d) => b + d.failures.length, 0), 0)} |`,
    );
  }
}
const footprints = ["A", "B", "C", "D", "D-bun", "M"].filter((s) => existsSync(new URL(`footprint-${s}-4.json`, dir))).map((s) => ({ ...load(`footprint-${s}-4.json`), label: s }));
if (footprints.length) {
  lines.push("\n### 4 agents, memory read as physical footprint (GB, one run each)\n");
  lines.push("| Setup | Peak | Steady | Released by closing 1 agent | Chrome renderers (steady) | MCP servers (steady) | Rest of Chrome (steady) |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of footprints) {
    const k = r.steady.byKind;
    const servers = sumKinds(k, (n) => n.startsWith("node") || n.startsWith("prototype") || n.startsWith("shared"));
    const renderers = k["chrome renderer"] ?? 0;
    lines.push(`| ${r.label} | ${mb(r.peak.totalMb)} | ${mb(r.steady.totalMb)} | ${mb(r.steady.totalMb - r.afterClosingOne.totalMb)} | ${mb(renderers)} | ${mb(servers)} | ${mb(sumKinds(k, (n) => n.startsWith("chrome")) - renderers)} |`);
  }
}
lines.push("\n### Steady RSS by process kind (MB, mean of runs)\n");
const KINDS = ["chrome browser", "chrome gpu", "chrome network", "chrome other helper", "chrome renderer", "node playwright-mcp", "prototype broker", "prototype shim", "shared playwright server"];
lines.push(`| Setup | Agents | ${KINDS.join(" | ")} | processes (peak) |`);
lines.push(`|---|---|${KINDS.map(() => "---").join("|")}|---|`);
for (const agents of [2, 4]) {
  for (const setup of ["A", "B", "C", "D", "M"]) {
    const rs = runs.filter((r) => r.setup === setup && r.agents === agents);
    if (!rs.length) continue;
    const cell = (k) => {
      const v = avg(rs.map((r) => r.steady.byKind[k] ?? 0));
      return v ? v.toFixed(0) : "–";
    };
    lines.push(`| ${setup} | ${agents} | ${KINDS.map(cell).join(" | ")} | ${avg(rs.map((r) => r.peak.processes)).toFixed(0)} |`);
  }
}
lines.push("\n### CPU time by process kind (s, mean of runs, 4 agents)\n");
lines.push(`| Setup | ${KINDS.join(" | ")} |`);
lines.push(`|---|${KINDS.map(() => "---").join("|")}|`);
for (const setup of ["A", "B", "C", "D", "M"]) {
  const rs = runs.filter((r) => r.setup === setup && r.agents === 4);
  if (!rs.length) continue;
  lines.push(`| ${setup} | ${KINDS.map((k) => { const v = avg(rs.map((r) => r.cpu.byKind[k] ?? 0)); return v ? v.toFixed(1) : "–"; }).join(" | ")} |`);
}

const soaks = ["A", "B", "C", "D"].filter((s) => existsSync(new URL(`soak-${s}.json`, dir))).map((s) => load(`soak-${s}.json`));
if (soaks.length) {
  lines.push("\n### Soak: one agent, MCP server and browser RSS (MB) as tool calls add up\n");
  lines.push("| Setup | Tool calls | MCP server(s) at start | at end | Chrome (all) at start | at end |");
  lines.push("|---|---|---|---|---|---|");
  const server = (s) => sumKinds(s.byKind, (k) => k.startsWith("node") || k.startsWith("prototype") || k.startsWith("shared"));
  const chrome = (s) => sumKinds(s.byKind, (k) => k.startsWith("chrome"));
  for (const soak of soaks) {
    const first = soak.series[0];
    const last = soak.series.at(-1);
    lines.push(`| ${soak.setup} | ${last.calls} | ${server(first)} | ${server(last)} | ${chrome(first)} | ${chrome(last)} |`);
  }
}

const chatty = ["chatty-A", "chatty-B", "chatty-C", "chatty-D", "chatty-footprint-A", "chatty-footprint-B", "chatty-footprint-C", "chatty-footprint-D", "chatty-footprint-D-nocapture", "chatty-footprint-M"]
  .filter((f) => existsSync(new URL(`${f}.json`, dir)))
  .map((f) => ({ ...load(`${f}.json`), metric: f.includes("footprint") ? "footprint" : "RSS", label: f.replace(/^chatty-(footprint-)?/, "") }));
if (chatty.length) {
  lines.push("\n### One agent left on a talkative dev page (200 console lines and 10 requests a second), MCP server memory (MB)\n");
  lines.push("| Setup | Metric | after 1 min | after 3 min | after 6 min | whole tree after 6 min |");
  lines.push("|---|---|---|---|---|---|");
  for (const c of chatty) {
    const at = (s) => c.series.reduce((a, x) => (Math.abs(x.s - s) < Math.abs(a.s - s) ? x : a)).serverMb;
    lines.push(`| ${c.label} | ${c.metric} | ${at(60)} | ${at(180)} | ${at(360)} | ${c.series.at(-1).totalMb} |`);
  }
}

if (existsSync(new URL("isolation.json", dir))) {
  const iso = load("isolation.json");
  const checks = Object.keys(iso.find((r) => r.checks)?.checks ?? {});
  lines.push("\n### Isolation between two agents on one browser\n");
  lines.push(`| Check | ${iso.map((r) => r.name).join(" | ")} |`);
  lines.push(`|---|${iso.map(() => "---").join("|")}|`);
  for (const c of checks) lines.push(`| ${c} | ${iso.map((r) => (r.checks?.[c] === true ? "pass" : r.checks?.[c] === false ? "**FAIL**" : `**FAIL** (${r.checks?.[c] ?? r.error})`)).join(" | ")} |`);
}
if (existsSync(new URL("render.json", dir))) {
  const render = load("render.json");
  const configs = Object.keys(render.diffs);
  lines.push("\n### Render parity against the user's Chrome, headed (REF): differing pixels, exact % / perceptual %\n");
  lines.push(`| Page | ${configs.join(" | ")} |`);
  lines.push(`|---|${configs.map(() => "---").join("|")}|`);
  for (const page of render.pages) {
    const cell = (d) => (!d ? "–" : d.size ? `size ${d.size}` : d.error ? "error" : `${d.exactPct} / ${d.perceptualPct}`);
    lines.push(`| ${page} | ${configs.map((c) => cell(render.diffs[c][page])).join(" | ")} |`);
  }
  const ref = render.dumps.REF ?? {};
  lines.push("\n### What the page sees, where it differs from REF\n");
  const columns = ["PLAIN", ...configs.filter((c) => c !== "REF2")].filter((c) => render.dumps[c]);
  lines.push(`| Value | REF | ${columns.join(" | ")} |`);
  lines.push(`|---|---|${columns.map(() => "---").join("|")}|`);
  for (const key of Object.keys(ref)) {
    const others = columns.map((c) => render.dumps[c]?.[key]);
    if (others.every((v) => JSON.stringify(v) === JSON.stringify(ref[key]))) continue;
    const show = (v) => String(v).replace(/\|/g, "/").slice(0, 60);
    lines.push(`| ${key} | ${show(ref[key])} | ${others.map((v) => (JSON.stringify(v) === JSON.stringify(ref[key]) ? "same" : show(v))).join(" | ")} |`);
  }
}
lines.push(`\nSetups: ${Object.entries(NAMES).map(([k, v]) => `${k} = ${v}`).join("; ")}.`);
console.log(lines.join("\n"));
