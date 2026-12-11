# Study: one shared Chromium for every chat's browser tool

**Status: study, not to merge.** No product behaviour changes. Nothing here is wired into the
daemon or the sidecar. The prototypes and their scripts are in `crates/browser-study/`, and they
reproduce every number below (`crates/browser-study/bench/all.sh`).

## Question

Browser QA agents are the largest memory users in Chauffeur's process tree. Each agent session
starts its own MCP servers (checked for Claude Code and Codex). With `@playwright/mcp`, N QA agents
mean N Chromes plus N `node playwright-mcp` processes, and the resource snapshots show that node
process growing. On one machine, two QA agents each held a Chrome of 1.3–1.6 GB (7 processes) plus
a playwright-mcp that grew from ~100 MB to 1.5–1.8 GB in ~100 minutes: about 3.7 GB per agent.

Should every chat share one Chromium, with one isolated browser context per chat? If so, what
should drive it, and does it render pages exactly as the user's Chrome does?

## Setups

| | Setup | What runs |
|---|---|---|
| **A** | Today | `@playwright/mcp --headless --isolated --browser chrome`, one per agent, each with its own Chrome. |
| **B** | Option 1 | One Chrome, and one `@playwright/mcp --cdp-endpoint <ws> --isolated` per agent. |
| **C** | Option 2: own Rust/CDP | `chauffeur-browser-study serve` (Rust, raw CDP over `tokio-tungstenite`, already a daemon dependency) owns one Chrome and opens a `Target.createBrowserContext` per chat. Its tools are a prototype with a DOM-outline snapshot. |
| **C′** | Option 2 on Rustwright | Rustwright as the Rust driver instead of our own CDP layer. **Not benchmarked: it fails the go/no-go criteria** (see Rustwright). |
| **D** | Option 2: shared Playwright | One process owned by Chauffeur (`bench/shared-playwright.mjs`, `playwright-core`) launches one Chrome over `--remote-debugging-pipe` (no CDP port) and opens a `browser.newContext()` per chat. Its own thin tools use Playwright's snapshot (`page.ariaSnapshot({ mode: "ai" })` with `aria-ref=` refs, the one playwright-mcp gives), keep per-chat console and request buffers of 200 entries, and close the chat's context when it stops. |
| **M** | D with playwright-mcp's tools | The same process, but each chat gets `@playwright/mcp`'s whole tool set, built in-process on the chat's context by `createConnection(config, contextGetter)` (`bench/shared-playwright-mcp.mjs`). The relay drops `browser_run_code_unsafe` (see Isolation). |

The agents of C, D and M reach the shared process through a stdio byte pipe
(`chauffeur-browser-study mcp`), as a session's MCP server would. In the product, Claude's and
Codex's tools would live in the existing sidecar, the way `mcp__chauffeur__*` already does.

Every setup runs the user's installed Google Chrome 158, headless for the memory runs. B and C use
the flags `@playwright/mcp` uses that matter for memory, the back-forward cache off above all.

## What was measured

- **Scenario** (`bench/run.mjs`), identical for every setup, with no LLM. Each scripted agent:
  - starts its MCP server over stdio;
  - logs into a local test site (form, HttpOnly session cookie, localStorage);
  - goes through 6 heavy public pages (Wikipedia, MDN, GitHub, The Verge, react.dev, BBC News)
    with navigate, scroll and snapshot, plus a screenshot on every other page;
  - visits a local heavy SPA-like page twice and clicks there (3,000-row table, 150 images, a
    running canvas, a 200k-object heap);
  - checks its login survived.

  That makes 36 tool calls per agent. 2, then 4 agents start together. After the scenario, all
  contexts stay open for 5 s (*steady*), then agent 1 closes (*released*). Each run was done twice,
  with setups interleaved.
- **Sampling.** Every 0.5 s, the process tree under the script, split by kind of process. The
  tables give RSS, and the 4-agent runs again as *physical footprint* (compressed and swapped pages
  included, what Activity Monitor shows). CPU time is per process, summed.
- **Growth.** One agent left 6 minutes on a talkative dev page that logs 200 console lines and
  sends 10 requests a second, like HMR and polling (`bench/chatty.mjs`). Also a soak of 440 tool
  calls (`bench/soak.mjs`).
- **Isolation.** Two agents on one browser (`bench/isolation.mjs`).
- **Render parity.** Every setup's pictures and page-visible values against the user's own Chrome
  (`bench/render.mjs`).

Machine: Apple Silicon, 15 cores, 48 GB, Retina display, macOS 27.2 in dark mode. Node 24.18,
Bun 1.4.3, `@playwright/mcp` 0.0.86, `playwright-core` 1.66.0-alpha.

## Memory and CPU

Whole tree, RSS in GB. Each cell is the mean of 2 runs, with each run in parentheses.

| Setup | Agents | Peak | Steady | Released by closing 1 agent | CPU (s) | Agent startup (s) | Scenario (s) |
|---|---|---|---|---|---|---|---|
| A today | 2 | 3.68 (3.70 / 3.66) | 3.66 | 1.84 | 47 | 1.5 | 28.7 |
| B option 1 | 2 | 3.43 (3.48 / 3.38) | 3.35 | 1.30 | 47 | 1.2, + 0.2 once | 26.5 |
| C own CDP | 2 | 2.48 (2.35 / 2.60) | 2.39 | 0.84 | 21 | 1.7, + 0.4 once | 14.4 |
| D shared Playwright | 2 | 3.16 (3.17 / 3.16) | 2.97 | 1.06 | 42 | 1.8, + 0.5 once | 21.6 |
| M | 2 | 2.96 (2.97 / 2.95) | 2.95 | 1.06 | 41 | 0.9, + 0.5 once | 29.9 |
| A today | 4 | 7.48 (7.41 / 7.54) | 7.46 | 2.12 | 118 | 2.3 | 34.1 |
| B option 1 | 4 | 6.38 (6.28 / 6.48) | 6.27 | 1.65 | 147 | 1.5, + 0.3 once | 38.4 |
| C own CDP | 4 | 4.63 (4.43 / 4.83) | 4.02 | 0.82 | 46 | 1.9, + 0.4 once | 17.6 |
| D shared Playwright | 4 | 5.41 (5.39 / 5.43) | 5.24 | 1.05 | 116 | 2.1, + 0.5 once | 30.4 |
| M | 4 | 5.15 (5.17 / 5.12) | 5.13 | 1.23 | 83 | 1.1, + 0.6 once | 28.8 |

No step failed in the runs that count. Two earlier M runs at 4 agents stopped on a scenario
fragility: a failed step left a navigation in flight, and the final check was not guarded. The
check is now guarded with one retry, and both runs were redone. No process was left behind.

4 agents, physical footprint (GB, one run each):

| Setup | Peak | Steady | Released by closing 1 agent | Renderers | MCP / driver processes | Rest of Chrome |
|---|---|---|---|---|---|---|
| A today | 5.65 | 4.36 | 1.51 | 2.53 | 1.16 | 0.66 |
| B option 1 | 5.04 | 4.10 | 1.16 | 2.53 | 1.23 | 0.33 |
| C own CDP | 2.92 | 2.26 | 0.57 | 1.90 | 0.01 | 0.34 |
| D shared Playwright, Node | 4.30 | 3.26 | 0.66 | 2.45 | 0.49 | 0.31 |
| D shared Playwright, Bun | 4.67 | 2.94 | 0.74 | 2.51 | 0.10 | 0.31 |
| M | 4.17 | 3.43 | 1.00 | 2.62 | 0.49 | 0.32 |

Steady RSS at 4 agents by process (MB):

| Setup | Browser | GPU | Network | Other helpers | Renderers | Driver process(es) |
|---|---|---|---|---|---|---|
| A | 885 | 485 | 408 | 174 | 4402 | 1284 (4 × node) |
| B | 310 | 140 | 188 | 52 | 4387 | 1342 (4 × node) |
| C | 274 | 135 | 184 | 43 | 3461 | 19 (broker + shims) |
| D | 263 | 130 | 185 | 49 | 4210 | 527 (one node + shims) |
| M | 262 | 136 | 176 | 52 | 4169 | 454 (one node + shims) |

What the numbers say:

- **Cost of each added agent**, from steady RSS between 2 and 4 agents:

  | A | B | C | D | M |
  |---|---|---|---|---|
  | 1.90 GB | 1.46 GB | 0.82 GB | 1.14 GB | 1.09 GB |

- **Sharing Chrome saves the browser, GPU, network and helper processes** (A → B, A → D): about
  0.45 GB per extra agent.
- **One shared driver instead of one node per agent** saves about 0.2 GB per agent (B → D). The
  shared Playwright process grows slowly with chats: 365 MB at 2 agents, 515 MB at 4. Under Bun
  (the sidecar's runtime) its footprint was 0.10 GB against 0.49 GB under Node (one run).
- **Renderers dominate everywhere** and do not shrink with sharing, because contexts do not share
  renderers.
  - A, B, D and M all build Playwright's aria snapshot, and land at 4.2–4.4 GB of renderers.
  - C's prototype snapshot is a lighter DOM outline: 3.5 GB of renderers, and about 40 % of the
    CPU of D.
  - **So part of C's lead is its lighter snapshot, not its architecture.** A production C would
    need a snapshot as complete as Playwright's, and its renderers and CPU would move toward D's.
    The driver gap between C and D is what remains: about 0.5 GB under Node, or about 0.1 GB
    under Bun.
- **CPU.** B costs more than A (+25 %), because everything is relayed over a CDP websocket. D costs
  the same as A. M uses 30 % less than A.

## Growth of the driver process

One agent on the talkative dev page, physical footprint of the MCP/driver process (MB):

| Setup | After 1 min | After 3 min | After 6 min |
|---|---|---|---|
| A (node playwright-mcp) | 344 | 662 | 749 |
| B (node playwright-mcp) | 350 | 656 | 726 |
| C (Rust broker) | 4 | 4 | 4 |
| D (shared Playwright, buffers capped at 200) | 318 | 606 | 700 |
| D, no console or request listener | 99 | 141 | 143 |
| M (playwright-mcp's tools in the shared process) | 338 | 638 | 726 |

- **The field's growth reproduces once the page talks**, and it comes from Playwright itself, not
  from playwright-mcp's buffers. D caps its own buffers at 200 entries and still reaches 700 MB.
  Without listeners it stays flat at ~140 MB. Subscribing to `console` and `request` makes
  Playwright keep a `ConsoleMessage` or `Request` object, with its handles, for every event while
  the page lives.
- **The fix in D** is to capture console and network through the page's own CDP session
  (`Runtime.consoleAPICalled`, `Network.*`) into a ring buffer. Playwright's events would then
  serve only the tools that need them.
- **M inherits the growth**, since playwright-mcp subscribes for its console and network tools.
  It would need an upstream cap or a fork of those two tools.
- The soak (440 calls, quiet pages) grows modestly for D: 194 → 354 MB RSS, as for A (194 → 369).

## Isolation (two agents, one browser)

| Check | B, default context | B `--isolated` | C | D | M |
|---|---|---|---|---|---|
| Agent 2 is logged out (agent 1's HttpOnly cookie) | **FAIL** | pass | pass | pass | pass |
| Agent 2 does not see agent 1's script cookie | **FAIL** | pass | pass | pass | pass |
| Agent 2 does not see agent 1's localStorage | **FAIL** | pass | pass | pass | pass |
| Agent 2 does not list agent 1's tab | pass † | pass | pass | pass | pass |
| Agent 2's tools cannot reach agent 1's cookies through the browser | **FAIL** | **FAIL** | pass | pass | pass ‡ |
| Agent 2's `evaluate` runs in its page, not in the server | pass | pass | pass | pass | pass |
| Agent 2 keeps working after agent 1's page crashed | **FAIL** | pass | pass | pass | pass |
| Agent 2 keeps working after agent 1's MCP server was killed | pass | pass | pass | pass | pass |
| Agent 1's pages close once its server is gone | pass | pass | pass | pass | pass |

- † In the default context both agents drive **the same tab**.
- ‡ Only because the relay drops `browser_run_code_unsafe`.

What is behind these results:

- **`@playwright/mcp` with `--cdp-endpoint` alone** uses the browser's default context. Logins,
  storage and even the tab are shared between agents.
- **`--isolated`** gives each connection its own context. But **`browser_run_code_unsafe` is a
  hole**: it runs Playwright code with `page` at hand. From agent 2,
  `page.context().browser().newBrowserCDPSession()` then `Storage.getCookies` for each context read
  agent 1's HttpOnly session cookie.
  - The tool is in the "core" capability, so no option of playwright-mcp removes it.
  - Option 1 also needs a CDP port on localhost that any local process can drive.
- **D and M** run Chrome over a pipe and give agents page-level tools only. `evaluate` runs in the
  page's main world, which has no `process`, `require` or `Bun`.

## Rustwright (C′)

Rustwright is the crate family `rustwright` and `rustwright-core` by Skyvern-AI,
<https://github.com/Skyvern-AI/rustwright>. It was evaluated from the published 0.3.1 source and
from `main` (December 2026); nothing was built.

- **Maturity.**
  - 3 releases (0.1.1 in July 2026, 0.3.0, 0.3.1 in November 2026) and ~1,050 downloads.
  - One crates.io owner, who wrote 174 of the ~200 commits. 9 contributors in total, MIT licence.
  - Its own `LIMITATIONS.md` says "alpha" and "behavioral parity is not fully proven".
  - The engine is one 68k-line `src/lib.rs`.
  - The product is Python-first: most of the Playwright-like surface lives in the pyo3/Python
    binding.
  - The Rust facade is synchronous, over a runtime of its own.
  - Its CDP layer is its own (`tokio-tungstenite`, `reqwest`), not chromiumoxide.
- **Open issues of note:** `window.open` popups hang (#295); `window.open` downloads are lost
  (#194); wait regressions (#286, #287); its CI flakes on navigation timeouts (#211).

| What our agents use | Rust API (0.3.1) | Proof |
|---|---|---|
| Aria snapshot with element refs | **Missing.** Python has `aria_snapshot(mode="ai")`. An unpublished `agent/` crate has a custom DOM walk that writes `data-rustwright-ref` attributes into the page (which pages can see) and skips iframes and shadow roots. | `agent/src/snapshot.js`, `agent/Cargo.toml` (`publish = false`) |
| Auto-waiting actions | Supported, on string selectors (no Locator type) | `rustwright-core/src/lib.rs`, `ActionabilityError` |
| Iframes, incl. cross-origin | Partial: `Page::click_in_frame` only; OOPIF support called "new" | `rustwright/src/lib.rs`, `LIMITATIONS.md` |
| Shadow DOM in selectors | Partial or unclear | core selector code |
| Dialogs | Supported | `PageEvent::Dialog`, `Dialog::accept`/`dismiss` |
| File upload | Partial: through a `FileChooser` event only | `rustwright/src/lib.rs` |
| Downloads | Partial: event only, no save path; #194 | `PageEvent::Download` |
| Screenshots | Page supported; element missing | `rustwright/src/lib.rs` |
| Console and network capture | Supported (pull-based records) | `console_records`, `network_records` |
| **Several isolated contexts in one browser** | **Missing.** The facade opens pages "in the browser's default context". `new_context` exists only in the Python binding. `main` (unreleased) adds a core `new_context()`/`close()`. | `rustwright/src/lib.rs:230`, `rustwright-core/src/lib.rs:34079` (pyo3) |
| Launch over a pipe | Supported, Unix only, selected by the process-global env var `RUSTWRIGHT_CDP_TRANSPORT=pipe` (default: a port) | `rustwright-core/src/lib.rs:55698` |
| Evaluate, keyboard/mouse, fill, select, hover | Supported (selector-based; no raw coordinates) | `rustwright/src/lib.rs` |

**Verdict: no-go today.** The published Rust API fails both criteria set for benchmarking it: it
has no isolated contexts and no snapshot with refs. So **setup E was not run**. Building on it
would mean pinning an unreleased git revision, writing our own snapshot and refs, and wrapping a
blocking API. All of that rests on one maintainer and an alpha.

## Render parity: does each setup draw pages exactly as the user's Chrome?

Rendering is done by the browser engine, not by the driver. A driver can change what the engine
draws in only three ways:

- **the binary** it launches;
- **its flags**;
- **what it emulates** (viewport, scale, color scheme, user agent).

Both C and D drive the user's own, unmodified Google Chrome. So parity is a question of flags and
emulation, and it can be proven by comparing pixels.

**Method** (`bench/render.mjs`):

- **Reference (REF):** the user's Google Chrome, headed, in a fresh profile, with nothing but a
  DevTools port to take the pictures. Its window is sized for a 1280×720 viewport, and it runs at
  the display's scale (DPR 2).
- **A second Chrome (PLAIN)**, opened like a person opens it (no port at all), posts what its
  page sees. It is identical to REF except `navigator.webdriver`, which a DevTools port alone sets
  to `true`.
- **Pages.** 10 of them:
  - six deterministic local pages: CSS effects with animations stopped, web fonts and emoji, a 2D
    canvas and a WebGL triangle, a light/dark page, an H.264 video with the codec table, and the
    bench's SPA page;
  - four public pages: Wikipedia, MDN, react.dev and GitHub.
- **Pictures.** Every configuration is pictured the same way, with `Page.captureScreenshot` on the
  full page up to 6000 CSS px. Pixels are counted with pixelmatch: *exact* (threshold 0) and
  *perceptual* (YIQ threshold 0.1, antialiasing ignored).
- **Noise floor.** A second reference session (REF2) gives each page's noise.

### 1. Which binary

| Binary | Used by | H.264 / AAC | HEVC | Widevine | WebGL | PDF viewer |
|---|---|---|---|---|---|---|
| Google Chrome (user's) | REF, C, D as configured here | yes | yes | yes, once its component is installed | Metal (Apple M5 Pro) | yes |
| Chrome for Testing 1243 (Playwright's "chromium") | Playwright headed default | yes | yes | **no** | Metal | yes |
| chrome-headless-shell 1243 | Playwright headless default | yes | **no** | no | **SwiftShader** (software) | **no** (0 plugins) |

Playwright's own builds differ in what pages can play and how they draw: no Widevine (DRM) in
either, and in the headless shell no HEVC and software WebGL. The headless shell is also the *old* headless,
with its own `HeadlessChrome` brands. **Launch the user's installed Google Chrome** (Playwright:
`executablePath`; C: the daemon's `find_chrome`). Widevine also needs component updates allowed
(no `--disable-component-update` or `--disable-background-networking`).

### 2. Pixels, exact % / perceptual % of differing pixels against REF

| Page | REF2 (noise) | C headed, our flags | Playwright headed, its defaults | Playwright headed, Chrome for Testing | **C headed, final** | **D headed, final** | **C headless, final** | **D headless, final** |
|---|---|---|---|---|---|---|---|---|
| css | 0 / 0 | 0 / 0 | 82.83 / 6.15 | 82.83 / 6.15 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| fonts | 0 / 0 | 0 / 0 | 0.38 / 0.05 | 0.38 / 0.05 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| canvas + WebGL | 0 / 0 | 0 / 0 | 16.52 / 0.43 | 16.52 / 0.43 | **0 / 0** | **0 / 0** | **0 / 0** | 0.36 / 0.14 |
| dark mode | 0 / 0 | 0 / 0 | 100 / 99.47 | 100 / 99.46 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| video frame | 0 / 0 | * | * | * | **0 / 0** | **0 / 0** | **0 / 0** | 0.35 / 0.09 |
| SPA | 0 / 0 | 0 / 0 | 58.84 / 0 | 58.84 / 0 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| Wikipedia | 0 / 0 | 0.001 / 0 | 4.00 / 0.01 | 4.25 / 0.14 | **0 / 0** | **0 / 0** | 0.001 / 0 | 0.001 / 0 |
| MDN | 0 / 0 | 0.007 / 0 | 99.67 / 97.44 | 99.65 / 96.57 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| react.dev | 0 / 0 | 0 / 0 | 100 / 98.24 | 100 / 98.24 | **0 / 0** | **0 / 0** | **0 / 0** | **0 / 0** |
| GitHub | 0 / 0 | 0.039 / 0.003 | 98.75 / 96.70 | 98.75 / 96.70 | 0.001 / 0 | 0.001 / 0 | 0.001 / 0 | 0.001 / 0 |

\* In the first pass the reference did not paint the video frame, so that row is not comparable.
In the last pass it did, and the final configurations match it.

Headless as configured for the memory runs (C at DPR 1, Playwright's 1280×720 at DPR 1) is not
comparable at all: its pictures are 1280 px wide against the reference's 2560.

**Why Playwright's defaults differ:**

- It forces `--force-color-profile=srgb`, while the display is P3. Every gradient and photo shifts
  slightly: 83 % of pixels differ exactly, 6 % perceptibly.
- It **emulates `prefers-color-scheme: light`** in every new context. MDN, react.dev, GitHub and
  the dark page render light, while the user sees them dark.

### 3. What pages see (values that differ from the user's Chrome)

| Value | User's Chrome (PLAIN) | C / D headless as run | Playwright defaults | Final headed C and D | Final headless C and D |
|---|---|---|---|---|---|
| `navigator.webdriver` | false | true | true | **false** | **false** |
| User agent | `Chrome/158` | `HeadlessChrome/158` | `HeadlessChrome` (headless) | same | `HeadlessChrome/158`: override it, keeping the brands metadata |
| UA brands | Chromium, Not.A/Brand, Google Chrome | same | HeadlessChrome… (headless shell) | same | same |
| `devicePixelRatio` | 2 | 1 | 1 (headless) | same | same |
| `screen` | 1512×982, depth 30 | 800×600, depth 24 | 800×600 | same | 756×491: pass the physical size to `--screen-info` |
| `prefers-color-scheme` | dark | dark (C) / light (D) | **light** (emulated) | same | dark (emulated from the system) |
| Widevine | yes | no | no | **yes** | **yes** |
| HEVC, plugins, PDF viewer, WebGL GPU | yes / 5 / yes / Metal | same | lost with Playwright's builds | same | same |
| Locale, time zone, languages | en-US, Europe/Paris | same | same, unless `locale` is set (`languages` becomes `en-US` only) | same | same |
| Notification permission | default | same | `denied` with the headless shell | same | same |

### 4. Verdict per setup and the launch configuration that gives parity

- **C (own CDP) and D (Playwright) are identical to the user's Chrome when headed**, with the
  final flags: 0 differing pixels on every page, and the same page-visible values.
  - **C headed:** the prototype's flags without `--headless`, `--disable-component-update` and
    `--disable-background-networking`, plus `--disable-blink-features=AutomationControlled`.
    No emulation, and the window sized for the viewport.
  - **D headed:** `chromium.launch({ executablePath: <user's Chrome>, headless: false,
    ignoreDefaultArgs: ["--force-color-profile=srgb", "--disable-component-update",
    "--disable-background-networking", "--enable-automation"], args:
    ["--disable-blink-features=AutomationControlled"] })`, then
    `newContext({ viewport: null, colorScheme: null })`.
- **Headless can be made identical in pixels**, using what makes the headless window look like
  the user's screen:
  - the same flags plus `--screen-info={<screen> devicePixelRatio=2 colorDepth=30}`,
    `--window-size=<outer size>` and `--force-color-profile=display-p3-d65`;
  - the system's color scheme set by emulation (`Emulation.setEmulatedMedia`, or Playwright's
    `colorScheme`).

  C reached 0 differing pixels on every page. D differed on 0.36 % of the WebGL canvas (0.14 %
  perceptible) and 0.35 % of the video frame.

  Two values still give headless away, and both are fixable:
  - the `HeadlessChrome` user agent: override it with its brands metadata;
  - `screen`: pass the physical size to `--screen-info`.

  Headless is therefore **identical with these flags**, except a small GPU readback difference
  through Playwright.
- **Playwright's defaults are not identical** (sRGB, light scheme). Nor are its bundled builds:
  no Widevine, and no HEVC and software WebGL in the headless shell.
- **The driver's language does not matter.** C (Rust) and D (Node/Bun) reach the same pixels,
  because both drive the same engine.
- **Re-implementing rendering itself in Rust** (an engine such as Servo) would never guarantee
  Chrome-identical output. It is a different engine, with its own layout, fonts, compositing and
  codecs. Parity is only possible by driving Chrome itself.

## Risks of a shared browser (C, D or M)

- **A browser crash takes every chat's pages down.** The host must relaunch Chrome and tell each
  chat its pages and logins are gone. Today a crash costs one chat.
- **One driver process serves every chat** (D, M). In D its JavaScript work is serialized, so a
  huge snapshot of one chat delays the others. Running it as its own process, apart from the
  sidecar, keeps a hang or a crash away from the agents.
- **A heavy page can slow the others**, because the browser, GPU and network processes are shared.
  B showed it (+13 % scenario time at 4 agents). C, D and M did not.
- **Each context starts logged out**, as today with `--isolated`. Keeping a login across sessions
  means saving and restoring a context's storage state per chat.
- **Headed parity means windows on the user's screen.** Headless with the parity flags gives the
  same pixels without them.

## MVP effort for each option

The plumbing Chauffeur already has:

- The sidecar serves `mcp__chauffeur__*` tools without a process per session: an in-process MCP
  server for Claude, and dynamic tools for Codex, which accept images.
- The daemon finds the machine's Chrome (`design_export::find_chrome`).
- **D runs under Bun.** `bun build --compile` of the shared Playwright server with `playwright-core`
  embedded works (+7 MB over an empty Bun binary): it launched Chrome over a pipe and returned an
  aria snapshot with refs. The sidecar binary can carry it in a browser mode, as a separate
  process from the same binary. No Node needed.

| | C: own Rust/CDP | C′: Rustwright | D: shared Playwright |
|---|---|---|---|
| Browser host and lifecycle: launch the user's Chrome with the parity flags over a pipe; a context per chat opened lazily and closed when the session ends, the chat is archived or the daemon stops; relaunch on crash; idle stop | 4–5 days, in the daemon | 4–5 days, plus wrapping a blocking API and the env-var pipe switch | 3–4 days, as a mode of the sidecar binary supervised by the daemon |
| Tools to agents: Claude in-process, Codex dynamic tools, a stdio shim for Vibe; screenshots as images | 3–4 days | 3–4 days | 3–4 days, the same wiring |
| Snapshot with refs, auto-wait, iframes, shadow DOM, dialogs, upload, downloads | **2–3 weeks**: we write them | **2–3 weeks**: snapshot and refs still ours, the rest partial | **free**: Playwright's |
| Console and network capture, bounded | 1 day | 1 day | 1–2 days, through the page's CDP session to avoid Playwright's retention |
| Tests, e2e, docs, ADR | 3–4 days | 3–4 days | 3–4 days |
| **MVP with parity of tools** | **~4–6 weeks** | **~4–6 weeks, on an alpha with one maintainer** | **~2 weeks** |
| MVP with the prototype's 7 tools only | ~1.5–2 weeks | — | ~1.5 weeks |

M is a faster start for D: playwright-mcp's whole tool set on each chat's context, with
`browser_run_code_unsafe` filtered out. It gives tool parity on day one, but its console and
network tools keep growing (~700 MB on a talkative page). It is a stepping stone, not the target.

**The user's own playwright MCP in Chauffeur sessions** needs a decision from Justin, recorded as
an ADR:

1. **Leave it.** Its cost stays, and agents see two browser tools.
2. **Turn it off while Chauffeur's browser is on.** Codex can disable a server per session
   (`mcp_servers.<name>.enabled = false`, to verify). Claude Code would need a strict MCP config
   (to verify). A deny rule hides the tools but still starts the process.
3. **A setting, off by default at first.**

The design chats' `headless-browser` would move to the same host.

## Recommendation

**D, a shared Playwright host owned by Chauffeur. Not C, and not C′.**

- **Memory.** D cuts the cost of each added agent from 1.90 GB to 1.14 GB (RSS).
  - It removes one node per agent and lets every chat share the browser, GPU and network
    processes.
  - C's further lead (0.82 GB) comes mostly from a snapshot lighter than Playwright's. A
    production C would close most of that gap. What would remain is the driver process: about
    0.5 GB under Node, about 0.1 GB under Bun.
- **Isolation.** D's is as good as C's: a pipe instead of a port, page-level tools only, and
  `evaluate` in the page.
- **Render parity.** D's is as good as C's, because parity depends on the binary and flags, not on
  the driver's language.
- **Effort.** D reaches the tool quality agents rely on in ~2 weeks, against ~4–6 for C.
- **Runtime.** It runs in the sidecar's runtime (Bun), as a mode of the same binary.

Conditions for D:

1. Its own process, not inside the sidecar.
2. The user's Google Chrome launched with the parity configuration above, not Playwright's
   defaults or its bundled builds.
3. Console and network captured through CDP into ring buffers, never Playwright's
   console/request events, which retain ~700 MB on a talkative page.
4. No browser-wide tool: no `browser_run_code_unsafe`, no raw CDP.

**C stays the fallback** if the shared host's JavaScript process ever proves a problem: its
architecture measured best. **Rustwright** can be looked at again once it publishes isolated
contexts and a snapshot with refs in its Rust API.

Suggested path:

1. An ADR with Justin (a browser host owned by Chauffeur; the user's own playwright MCP).
2. MVP D behind a setting, starting from M's tool set if speed matters.
3. Replace the console and network tools with CDP ring buffers.
4. Measure on real QA sessions (resources.log).
5. Idle-page hygiene for the renderers, still the largest cost.

## Caveats

- **Memory pressure.** The machine ran other agents during the study (11–15 GB of swap in use).
  RSS under-reports what macOS compressed or swapped out. Runs were interleaved, and the
  footprint pass shows the same ranking.
- **The headless memory runs** used each setup's default emulation, not the parity flags. The
  parity flags raise the scale to the display's (DPR 2), which costs more renderer memory in
  every setup alike.
- **Single runs.** The Bun footprint (0.10 GB) and the render pass are single runs. The public
  pages' noise floor (REF2) was at most 0.04 % of pixels.
- **Field cost.** The field launches `npx @playwright/mcp@latest`, which adds an `npm exec`
  process (~120 MB) per session, so today's cost is above A's.

## Reproduce

```sh
cd crates/browser-study/bench
./all.sh              # builds, installs pinned packages, runs every memory, growth and isolation test
RENDER=1 ./all.sh     # the same, plus render parity (opens Chrome windows on the screen)
node summarize.mjs    # prints every table from results/
```

The scripts use temp folders only (never `~/.chauffeur`), kill every process they start and remove
their Chrome profiles. Raw results are in `bench/results/`. Screenshots go to
`bench/results/render-shots/`, which is not committed. `STUDY_CHROME` picks another Chrome,
`STUDY_RUNTIME=bun` runs D's host under Bun, `STUDY_METRIC=footprint` measures physical footprint,
and `PLAYWRIGHT_BUILDS` points at Playwright's cached builds.
