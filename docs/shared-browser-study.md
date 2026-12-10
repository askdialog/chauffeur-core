# Study: one shared Chromium for every chat's browser tool

**Status: study, not to merge.** No product behaviour changes. The prototype in
`crates/browser-study/` is not wired into the daemon. Its scripts make the numbers below
reproducible (`crates/browser-study/bench/all.sh`).

## Question

Browser QA agents are the largest memory users in Chauffeur's process tree. Each agent session
starts its own MCP servers (checked for Claude Code and Codex). With `@playwright/mcp`, N QA agents
mean N Chromes plus N `node playwright-mcp` processes, and the resource snapshots show that the
node process grows over time. On one machine, two QA agents each held a Chrome of 1.3–1.6 GB
(7 processes) plus a playwright-mcp that grew from ~100 MB to 1.5–1.8 GB in ~100 minutes, about
3.7 GB per agent.

Should every chat share one Chromium, with one isolated browser context per chat? Two ways to get
there:

- **Option 1 (B).** Keep `@playwright/mcp` and point every session at one shared Chrome
  (`--cdp-endpoint`).
- **Option 2 (C).** A browser tool served by Chauffeur. The daemon runs one Chromium, talks CDP
  itself, gives each chat its own context (`Target.createBrowserContext`) and disposes it when
  the session ends.

Both are compared with today's setup (**A**), where each agent runs `@playwright/mcp` with its own
Chrome.

## What was measured

- **Scenario** (`bench/run.mjs`), identical for every setup and with no LLM. Each scripted agent
  starts its MCP server over stdio and logs into a local test site (form, HttpOnly session cookie,
  localStorage). It then goes through 6 heavy public pages (Wikipedia, MDN, GitHub, The Verge,
  react.dev, BBC News), doing navigate, scroll, snapshot and a screenshot on every other page. It
  visits a local heavy SPA-like page twice (3,000-row table, 150 images, a running canvas, a 200k
  object heap) and clicks there. Last, it checks its login survived. That makes 36 tool calls and
  about 26 navigations or interactions per agent. 2, then 4 agents start together. After the
  scenario, all contexts stay open for 5 s (*steady*), then agent 1 closes (*released*).
- **Setups.** Every setup uses the same Google Chrome (158, `--headless`). B and C launch it with
  the flags `@playwright/mcp` uses that matter for memory, the back-forward cache off above all.
  - **A:** `playwright-mcp --headless --isolated --browser chrome`, one per agent.
  - **B:** one Chrome, and `playwright-mcp --cdp-endpoint <ws> --isolated` per agent.
  - **C:** `chauffeur-browser-study serve` owns one Chrome. Each agent's stdio server is
    `chauffeur-browser-study mcp`, a byte pipe to it.
- **Sampling.** Every 0.5 s, the whole process tree under the script, split by kind: browser,
  GPU, network, other helpers, renderers, node, prototype. The tables give RSS, and the 4-agent
  runs again as *physical footprint* (see the caveats). CPU time is per process, summed. Each
  RSS run was done twice, with setups interleaved.
- **Isolation** (`bench/isolation.mjs`), with 2 agents on one browser.
- **Growth.** A soak of 440 tool calls on one agent (`bench/soak.mjs`), and one agent left 6
  minutes on a talkative dev page (`bench/chatty.mjs`).

Machine: Apple Silicon, 15 cores, 48 GB, macOS 27.2, node 24.18, `@playwright/mcp` 0.0.86.

## Results

### Memory and CPU, whole tree (RSS, GB; mean of 2 runs, then each run)

| Setup | Agents | Peak | Steady | Released by closing 1 agent | CPU (s) | Agent startup (s) | Scenario (s) |
|---|---|---|---|---|---|---|---|
| A today | 2 | 3.68 (3.67 / 3.70) | 3.50 | 1.77 | 45 | 1.4 | 28.8 |
| B option 1 | 2 | 3.53 (3.40 / 3.67) | 3.39 | 1.35 | 49 | 1.3, + 0.3 once | 28.8 |
| C option 2 | 2 | 2.58 (2.55 / 2.61) | 2.45 | 0.96 | 20 | 1.7, + 0.4 once | 14.7 |
| A today | 4 | 7.17 (7.39 / 6.96) | 7.02 | 1.96 | 99 | 2.0 | 32.4 |
| B option 1 | 4 | 5.98 (5.80 / 6.16) | 5.87 | 1.59 | 128 | 1.6, + 0.2 once | 35.7 |
| C option 2 | 4 | 4.42 (4.55 / 4.29) | 4.01 | 0.83 | 39 | 1.9, + 0.5 once | 17.0 |

No step failed in any run, and no process was left behind.

The same 4 agents, memory read as physical footprint (GB, one run each):

| Setup | Peak | Steady | Released by closing 1 agent | Renderers | MCP servers | Rest of Chrome |
|---|---|---|---|---|---|---|
| A today | 5.68 | 4.46 | 1.47 | 2.55 | 1.23 | 0.67 |
| B option 1 | 4.87 | 3.65 | 0.94 | 2.15 | 1.16 | 0.33 |
| C option 2 | 4.03 | 2.27 | 0.50 | 1.92 | 0.01 | 0.33 |

By process kind, steady RSS at 4 agents (MB):

| Setup | Browser | GPU | Network | Other helpers | Renderers | node playwright-mcp | Prototype (broker + shims) |
|---|---|---|---|---|---|---|---|
| A | 835 | 461 | 375 | 166 | 4175 | 1178 | – |
| B | 276 | 123 | 156 | 47 | 4177 | 1227 | – |
| C | 266 | 129 | 183 | 43 | 3463 | – | 20 |

What the tables say:

- **The cost of each added agent**, from steady RSS between 2 and 4 agents: A 1.76 GB, B
  1.24 GB, C 0.78 GB.
- **Sharing Chrome (A → B) saves the browser, GPU, network and helper processes:** ~0.35 GB per
  extra agent. Nothing else changes, since node and the renderers stay the same.
- **Dropping playwright-mcp (B → C) saves its node process:** ~0.3 GB per agent after one
  scenario, and that cost grows (below). The prototype's broker and shims weigh 20 MB for 4
  agents. In the product, Claude's and Codex's tools would live in the existing sidecar, so no
  process would be added per session at all.
- **Renderers dominate every setup**, at 55–85 % of the footprint. A browser context does not
  share renderers with another context, so sharing the browser does not shrink them. They are
  the next lever, and only option 2 can pull it (see the recommendation).
- **CPU.** B costs *more* CPU than A (+30 %): its browser process and node relay everything over
  the CDP websocket. C uses about 40 % of A's CPU, but part of that gap is the prototype's
  lighter snapshot (see the caveats).

### Growth of the MCP server

| Test | A (node) | B (node) | C (shim) |
|---|---|---|---|
| Soak, 440 tool calls, RSS at start → end (MB) | 194 → 369 | 214 → 86 * | 7 → 6 |
| Talkative dev page, footprint after 1 / 3 / 6 min (MB) | 344 / 662 / 749 | 350 / 656 / 726 | – |
| Talkative dev page, RSS after 1 / 3 / 6 min (MB) | 70 / 138 / 146 * | 367 / 631 / 731 | 3 / 5 / 5 |

\* Values read while macOS compressed and swapped the process's memory. Under that pressure RSS
under-reports, which is why the footprint rows exist.

The field's growth reproduces once the page talks. A dev page that logs 200 console lines and
sends 10 requests a second (HMR, polling) takes playwright-mcp from ~150 MB to ~750 MB in 6
minutes, the same with or without a shared Chrome. playwright-mcp keeps each tab's console
messages and network requests for `browser_console_messages` and `browser_network_requests`. The
growth flattens around 730–750 MB, so its buffers look bounded, but at a size that matters once
multiplied by every QA agent. **Option 1 keeps this growth. Option 2 decides what is kept and
caps it.**

### Isolation (two agents, one browser)

| Check | B, default context (no `--isolated`) | B, `--isolated` | C prototype |
|---|---|---|---|
| Agent 2 is logged out (agent 1's HttpOnly cookie) | **FAIL** | pass | pass |
| Agent 2 does not see agent 1's script cookie | **FAIL** | pass | pass |
| Agent 2 does not see agent 1's localStorage | **FAIL** | pass | pass |
| Agent 2 does not list agent 1's tab | pass † | pass | pass |
| Agent 2's tools cannot reach agent 1's cookies through the browser | **FAIL** | **FAIL** | pass |
| Agent 2 keeps working after agent 1's page crashed | **FAIL** | pass | pass |
| Agent 2 keeps working after agent 1's MCP server was killed | pass | pass | pass |
| Agent 1's pages close once its server is gone | pass | pass | pass |

† In the default context both agents drive **the same tab** (one page in the whole browser).
Agent 2 navigated it away from agent 1's page, and agent 1's crash broke agent 2's navigation.

- With `--cdp-endpoint` alone, `@playwright/mcp` uses the browser's default context
  (`browser.contexts()[0]`): logins, storage and the tab itself are shared. That disqualifies it.
- `--isolated` fixes the plain tools: each connection gets a `newContext()`, disposed when the
  server exits.
- **But `--isolated` is not a boundary.** `@playwright/mcp` exposes `browser_run_code_unsafe`,
  which runs Playwright code with the browser at hand. From agent 2,
  `page.context().browser().newBrowserCDPSession()`, then `Target.getTargets` and
  `Storage.getCookies` for each context, read agent 1's HttpOnly `session` cookie. A page's
  prompt injection could do the same. On top of that, option 1 needs a CDP port on localhost
  that any local process can drive.
- Option 2 gives an agent page-level tools only. The daemon keeps the browser-level CDP session
  to itself, and can drive Chrome over `--remote-debugging-pipe` with no port at all.

## Caveats

- **Memory pressure.** The machine ran other agents during the study (11–15 GB of swap in use).
  RSS under-reports pages macOS compressed or swapped out. Runs were interleaved so the pressure
  hit every setup alike, and the 4-agent footprint pass shows the same ranking with steadier
  values.
- **C's tools are lighter than Playwright's.** The prototype's snapshot is a DOM outline that
  skips iframes and shadow roots, and its waiting is "document complete + 400 ms". Playwright
  builds a full aria snapshot and has finer waiting. That explains part of C's lower renderer
  CPU, its shorter scenario and some of its renderer memory. The architecture gains (one browser
  base, no node per agent, no growth) do not depend on it. A production tool needs
  Playwright-grade snapshots and will cost somewhat more renderer CPU than the prototype.
- **Headless only.** The field's agents ran headed Chrome (a window each), which costs more per
  Chrome. Sharing would save at least as much there, but that was not measured.
- **The field launches `npx @playwright/mcp@latest`**, which adds an `npm exec` process per
  session (~120 MB RSS seen on this machine) on top of the node server. The A setup here started
  `cli.js` directly, so today's real cost per agent is higher than A's.

## Risks of a shared browser (option 2)

- **A browser crash takes every chat's pages down.** The daemon has to relaunch Chromium and tell
  each chat its pages and logins are gone. Today a crash costs one chat.
- **A heavy page can slow the others.** Renderers are separate processes, but the browser, GPU
  and network processes are shared. In B at 4 agents, the shared browser process used 2.3× A's
  CPU and the scenario ran 10 % slower. C did not show it, but its load was lighter.
- **Each context starts logged out.** So does today's `--isolated`. Keeping a login across
  sessions means saving and restoring the context's storage state (cookies, localStorage) per
  chat. Option 2 can do that, at the cost of credentials stored by Chauffeur.
- **Tool parity is the main cost.** Agents rely on what playwright-mcp offers: aria snapshots
  with refs, iframes, dialogs, file upload, forms, console and network logs, tabs, waits. Missing
  pieces show up as agents that fail QA.
- **The user cannot watch a headless browser.** Showing a chat's browser needs a headed mode or
  a screencast in the app: a product decision.

## Effort to wire option 2 into the daemon

Most of the plumbing already exists:

- The daemon finds the machine's Chrome (`design_export::find_chrome`).
- The sidecar already serves Chauffeur's own tools to every session without a process per
  session: an in-process MCP server for Claude (`mcp__chauffeur__*`), and dynamic tools for Codex,
  whose results accept images (`inputImage`).

| Piece | Estimate |
|---|---|
| Daemon browser service. Launch on first use, over `--remote-debugging-pipe`. One context per chat, opened lazily and disposed when the session closes, the chat is archived or the daemon stops. Relaunch on crash and tell the chats. Stop when idle. Bounded per-tab console and network buffers. | 4–5 days |
| Protocol and sidecar. A `browser.*` method from sidecar to daemon. The tools in the `chauffeur` namespace for Claude (in-process MCP) and Codex (dynamic tools, screenshots as images). A stdio shim (`chauffeur browser-mcp`) for Vibe, which only takes MCP servers. | 3–4 days |
| Tool parity: aria snapshot with refs (Accessibility domain, or Playwright's injected script vendored), iframes, shadow DOM, waits, dialogs, upload, select, hover, keys, forms, back, tabs, console and network logs, resize. | 2–3 weeks |
| Tests and e2e (an e2e-chat step with a QA prompt), docs, an ADR. | 3–4 days |
| **Total** | **~4–6 weeks for parity**; an MVP with the prototype's tools and the full lifecycle in ~1.5–2 weeks |

**The user's own playwright MCP in Chauffeur sessions** needs a decision from Justin, recorded
as an ADR:

1. **Leave it.** Sessions where it is configured keep paying its cost, and agents see two browser
   tools.
2. **Turn it off while Chauffeur's browser is on.** Codex can disable a server per session
   (`mcp_servers.<name>.enabled = false` as a config override, to verify). Claude Code would need
   a strict MCP config or settings that skip the user's server (to verify). A deny rule on
   `mcp__playwright__*` hides the tools but still starts the process.
3. **A setting, off by default at first**, that does option 2 for users who opt in.

The design chats' `headless-browser` (`@playwright/mcp@0.0.83 --headless --isolated` per design
chat) would move to the same service.

Option 1, for comparison, is 2–3 days: launch one Chrome, inject `--cdp-endpoint … --isolated`.
It saves ~0.35 GB per extra agent and nothing on the node growth, costs more CPU, and leaves the
isolation hole above.

## Recommendation

**Option 2, the browser served by Chauffeur, and not option 1.**

- **Memory.** Option 1 saves the least of the two: ~30 % of the steady memory per added agent,
  none of the node growth, +30 % CPU. Option 2 cuts the per-agent cost by ~55 % (1.76 → 0.78 GB
  steady RSS) and removes the process that grows to ~750 MB on a talkative page.
- **Isolation.** Option 1's isolation is breakable from inside the tool set
  (`browser_run_code_unsafe`) and from any local process (the CDP port). Option 2 keeps the
  browser-level control in the daemon.
- **The next lever.** Renderers stay the largest cost (55–85 %) whatever the setup. Only option 2
  can act on them: close a chat's pages when it goes idle, cap tabs per chat, save and restore a
  context's storage state so a login survives that.

Suggested path:

1. An ADR with Justin: the browser tool belongs to Chauffeur, and what happens to the user's own
   playwright MCP.
2. The MVP behind a setting, measured again on real QA sessions (resources.log).
3. Tool parity, in the order QA agents call the tools.
4. Idle-page hygiene for the renderers.

## Reproduce

```sh
cd crates/browser-study/bench
./all.sh   # builds the prototype, installs the pinned @playwright/mcp, runs everything (~1h15)
```

It uses temp folders only (never `~/.chauffeur`). It kills every process it started, and removes
its Chrome profiles. Raw results are in `bench/results/`, and `node summarize.mjs` prints the
tables. `STUDY_CHROME` picks another Chrome, `ROUNDS` and `SOAK` the number of rounds and soak
turns.
