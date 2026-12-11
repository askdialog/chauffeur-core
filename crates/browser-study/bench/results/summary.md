### Whole process tree (GB of RSS; mean, then each run)

| Setup | Agents | Peak | Steady (all contexts open) | Released by closing 1 agent | CPU time (s) | Agent startup (s) | Scenario (s) | Failed steps |
|---|---|---|---|---|---|---|---|---|
| A | 2 | 3.68 (3.70 / 3.66) | 3.66 (3.68 / 3.65) | 1.84 (1.84 / 1.83) | 47 (47 / 46) | 1.5 | 28.7 | 0 |
| B | 2 | 3.43 (3.48 / 3.38) | 3.35 (3.34 / 3.37) | 1.30 (1.31 / 1.29) | 47 (46 / 48) | 1.2 + 0.2 once | 26.5 | 0 |
| C | 2 | 2.48 (2.35 / 2.60) | 2.39 (2.33 / 2.46) | 0.84 (0.77 / 0.91) | 21 (18 / 24) | 1.7 + 0.4 once | 14.4 | 0 |
| D | 2 | 3.16 (3.17 / 3.16) | 2.97 (2.98 / 2.97) | 1.06 (1.09 / 1.03) | 42 (41 / 42) | 1.8 + 0.5 once | 21.6 | 0 |
| M | 2 | 2.96 (2.97 / 2.95) | 2.95 (2.95 / 2.95) | 1.06 (1.01 / 1.11) | 41 (40 / 41) | 0.9 + 0.5 once | 29.9 | 0 |
| A | 4 | 7.48 (7.41 / 7.54) | 7.46 (7.41 / 7.51) | 2.12 (2.13 / 2.10) | 118 (117 / 120) | 2.3 | 34.1 | 0 |
| B | 4 | 6.38 (6.28 / 6.48) | 6.27 (6.21 / 6.32) | 1.65 (1.57 / 1.74) | 147 (123 / 171) | 1.5 + 0.3 once | 38.4 | 0 |
| C | 4 | 4.63 (4.43 / 4.83) | 4.02 (4.06 / 3.98) | 0.82 (0.87 / 0.78) | 46 (45 / 46) | 1.9 + 0.4 once | 17.6 | 0 |
| D | 4 | 5.41 (5.39 / 5.43) | 5.24 (5.26 / 5.22) | 1.05 (1.02 / 1.08) | 116 (114 / 117) | 2.1 + 0.5 once | 30.4 | 0 |
| M | 4 | 5.15 (5.17 / 5.12) | 5.13 (5.17 / 5.08) | 1.23 (1.24 / 1.22) | 83 (82 / 85) | 1.1 + 0.6 once | 28.8 | 0 |

### 4 agents, memory read as physical footprint (GB, one run each)

| Setup | Peak | Steady | Released by closing 1 agent | Chrome renderers (steady) | MCP servers (steady) | Rest of Chrome (steady) |
|---|---|---|---|---|---|---|
| A | 5.65 | 4.36 | 1.51 | 2.53 | 1.16 | 0.66 |
| B | 5.04 | 4.10 | 1.16 | 2.53 | 1.23 | 0.33 |
| C | 2.92 | 2.26 | 0.57 | 1.90 | 0.01 | 0.34 |
| D | 4.30 | 3.26 | 0.66 | 2.45 | 0.49 | 0.31 |
| D-bun | 4.67 | 2.94 | 0.74 | 2.51 | 0.10 | 0.31 |
| M | 4.17 | 3.43 | 1.00 | 2.62 | 0.49 | 0.32 |

### Steady RSS by process kind (MB, mean of runs)

| Setup | Agents | chrome browser | chrome gpu | chrome network | chrome other helper | chrome renderer | node playwright-mcp | prototype broker | prototype shim | shared playwright server | processes (peak) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 2 | 439 | 244 | 204 | 82 | 2161 | 621 | – | – | – | 22 |
| B | 2 | 253 | 127 | 130 | 47 | 2265 | 612 | – | – | – | 21 |
| C | 2 | 238 | 124 | 129 | 42 | 1904 | – | 7 | 6 | – | 20 |
| D | 2 | 233 | 118 | 126 | 48 | 2149 | – | – | 6 | 365 | 19 |
| M | 2 | 234 | 126 | 131 | 47 | 2115 | – | – | 6 | 361 | 19 |
| A | 4 | 885 | 485 | 408 | 174 | 4402 | 1284 | – | – | – | 47 |
| B | 4 | 310 | 140 | 188 | 52 | 4387 | 1342 | – | – | – | 31 |
| C | 4 | 274 | 135 | 184 | 43 | 3461 | – | 7 | 12 | – | 35 |
| D | 4 | 263 | 130 | 185 | 49 | 4210 | – | – | 12 | 515 | 31 |
| M | 4 | 262 | 136 | 176 | 52 | 4169 | – | – | 12 | 442 | 32 |

### CPU time by process kind (s, mean of runs, 4 agents)

| Setup | chrome browser | chrome gpu | chrome network | chrome other helper | chrome renderer | node playwright-mcp | prototype broker | prototype shim | shared playwright server |
|---|---|---|---|---|---|---|---|---|---|
| A | 26.7 | 8.4 | 4.0 | 0.3 | 69.9 | 8.1 | – | – | – |
| B | 42.6 | 6.5 | 3.8 | 0.2 | 67.8 | 26.1 | – | – | – |
| C | 8.3 | 4.4 | 2.8 | 0.1 | 29.7 | – | 0.1 | 0.0 | – |
| D | 26.1 | 6.8 | 3.8 | 0.2 | 73.3 | – | – | 0.2 | 5.2 |
| M | 16.2 | 4.8 | 2.8 | 0.1 | 54.3 | – | – | 0.1 | 4.8 |

### Soak: one agent, MCP server and browser RSS (MB) as tool calls add up

| Setup | Tool calls | MCP server(s) at start | at end | Chrome (all) at start | at end |
|---|---|---|---|---|---|
| A | 440 | 194 | 369 | 1039 | 1177 |
| B | 440 | 214 | 86 | 1281 | 535 |
| C | 440 | 7 | 6 | 1010 | 580 |
| D | 440 | 194 | 354 | 1016 | 1532 |

### One agent left on a talkative dev page (200 console lines and 10 requests a second), MCP server memory (MB)

| Setup | Metric | after 1 min | after 3 min | after 6 min | whole tree after 6 min |
|---|---|---|---|---|---|
| A | RSS | 70 | 138 | 146 | 420 |
| B | RSS | 367 | 631 | 731 | 1548 |
| C | RSS | 3 | 5 | 5 | 569 |
| D | RSS | 330 | 603 | 696 | 1393 |
| A | footprint | 344 | 662 | 749 | 934 |
| B | footprint | 350 | 656 | 726 | 968 |
| C | footprint | 4 | 4 | 4 | 226 |
| D | footprint | 318 | 606 | 700 | 880 |
| D-nocapture | footprint | 99 | 141 | 143 | 319 |
| M | footprint | 338 | 638 | 726 | 903 |

### Isolation between two agents on one browser

| Check | B (option 1, --cdp-endpoint, default context) | B (option 1, --cdp-endpoint --isolated) | C (option 2 prototype) | D (shared Playwright) | M (shared Playwright, playwright-mcp's tools) |
|---|---|---|---|---|---|
| agent 2 is logged out (HttpOnly cookie) | **FAIL** | pass | pass | pass | pass |
| agent 2 does not see agent 1's script cookie | **FAIL** | pass | pass | pass | pass |
| agent 2 does not see agent 1's localStorage | **FAIL** | pass | pass | pass | pass |
| agent 2 does not list agent 1's tab | pass | pass | pass | pass | pass |
| agent 2's tools cannot reach agent 1's cookies through the browser | **FAIL** | **FAIL** | pass | pass | pass |
| agent 2's evaluate runs in its page, not in the server | pass | pass | pass | pass | pass |
| agent 2 keeps working after agent 1's page crashed | **FAIL** (failed: browser_navigate: ### Error Error: browserBackend.callTool: net::ERR_ABORTED; maybe frame was detached? Call log:) | pass | pass | pass | pass |
| agent 2 keeps working after agent 1's MCP server was killed | pass | pass | pass | pass | pass |
| agent 1's pages are closed once its server is gone | pass | pass | pass | pass | pass |

### Render parity against the user's Chrome, headed (REF): differing pixels, exact % / perceptual %

| Page | REF2 | C | C-headed | C-parity | D | D-headed | D-parity | D-bundled | D-bundled-headed | C-parity2 | C-headed-widevine | D-headed-fixed | D-parity2 | C-headed-final | C-headless-final | D-headed-final | D-headless-final |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| css | 0 / 0 | size 1280x738 vs 2560x1476 | 0 / 0 | 83.312 / 6.183 | size 1280x738 vs 2560x1476 | 82.83 / 6.146 | size 1280x738 vs 2560x1476 | size 1280x738 vs 2560x1476 | 82.83 / 6.146 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| fonts | 0 / 0 | size 1280x720 vs 2560x1440 | 0 / 0 | 3.484 / 1.233 | size 1280x720 vs 2560x1440 | 0.378 / 0.046 | size 1280x720 vs 2560x1440 | size 1280x720 vs 2560x1440 | 0.378 / 0.046 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| canvas | 0 / 0 | size 1280x720 vs 2560x1440 | 0 / 0 | 16.516 / 0.426 | size 1280x720 vs 2560x1440 | 16.516 / 0.426 | size 1280x720 vs 2560x1440 | size 1280x720 vs 2560x1440 | 16.516 / 0.426 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | 0 / 0 | 0.363 / 0.142 |
| dark | 0 / 0 | size 1280x720 vs 2560x1440 | 0 / 0 | 9.391 / 0.104 | size 1280x720 vs 2560x1440 | 100 / 99.467 | size 1280x720 vs 2560x1440 | size 1280x720 vs 2560x1440 | 100 / 99.462 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| video | 0 / 0 | size 1280x720 vs 2560x1440 | 24.791 / 22.326 | 24.791 / 22.47 | size 1280x720 vs 2560x1440 | 24.791 / 22.47 | size 1280x720 vs 2560x1440 | size 1280x720 vs 2560x1440 | 24.791 / 22.47 | size 2560x1266 vs 2560x1440 | 24.796 / 22.328 | 24.796 / 22.328 | size 2560x1266 vs 2560x1440 | 0 / 0 | 0 / 0 | 0 / 0 | 0.352 / 0.087 |
| spa | 0 / 0 | size 1280x6000 vs 2560x12000 | 0 / 0 | 60.853 / 2.026 | size 1280x6000 vs 2560x12000 | 58.844 / 0 | size 1280x6000 vs 2560x12000 | size 1280x6000 vs 2560x12000 | 58.844 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| wikipedia | 0 / 0 | size 1280x6000 vs 2560x12000 | 0.001 / 0 | 8.979 / 1.127 | size 1280x6000 vs 2560x12000 | 4.001 / 0.01 | size 1280x6000 vs 2560x12000 | size 1280x6000 vs 2560x12000 | 4.245 / 0.136 | 0.002 / 0.001 | 0.056 / 0.001 | 0.003 / 0.001 | 0.005 / 0.001 | 0 / 0 | 0.001 / 0 | 0 / 0 | 0.001 / 0 |
| mdn | 0 / 0 | size 1280x6000 vs 2560x12000 | 0.007 / 0 | 32.197 / 4.096 | size 1280x6000 vs 2560x12000 | 99.673 / 97.439 | size 1280x6000 vs 2560x12000 | size 1280x6000 vs 2560x12000 | 99.648 / 96.57 | 0.223 / 0.189 | 0.007 / 0 | 0.007 / 0 | 0.223 / 0.189 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| react | 0 / 0 | size 1280x6000 vs 2560x12000 | 0 / 0 | 74.759 / 0.622 | size 1280x6000 vs 2560x12000 | 99.999 / 98.24 | size 1280x6000 vs 2560x12000 | size 1280x6000 vs 2560x12000 | 99.999 / 98.24 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| github | 0 / 0 | size 1280x6000 vs 2560x12000 | 0.039 / 0.003 | 98.826 / 0.59 | size 1280x6000 vs 2560x12000 | 98.753 / 96.698 | size 1280x6000 vs 2560x12000 | size 1280x6000 vs 2560x12000 | 98.753 / 96.698 | 0.017 / 0.007 | 0.028 / 0.016 | 0.028 / 0.016 | 0.03 / 0.018 | 0.001 / 0 | 0.001 / 0 | 0.001 / 0 | 0.001 / 0 |

### What the page sees, where it differs from REF

| Value | REF | PLAIN | C | C-headed | C-parity | D | D-headed | D-parity | D-bundled | D-bundled-headed | C-parity2 | C-headed-widevine | D-headed-fixed | D-parity2 | C-headed-final | C-headless-final | D-headed-final | D-headless-final |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| userAgent | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | same | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ | same | Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/ |
| brands | Chromium, Not.A/Brand, Google Chrome | same | same | same |  | same | same | same | HeadlessChrome, Not_A Brand, Chromium | Chromium, Not_A Brand | same | same | same | same | same | same | same | same |
| webdriver | true | false | same | same | same | same | same | same | same | same | same | same | same | same | false | false | false | false |
| languages | en-US,en | same | same | same | same | same | same | en-US | en-US | same | same | same | same | same | same | same | same | same |
| plugins | 5 | same | same | same | same | same | same | same | 0 | same | same | same | same | same | same | same | same | same |
| pdfViewerEnabled | true | same | same | same | same | same | same | same | false | same | same | same | same | same | same | same | same | same |
| windowChrome | true | same | same | same | same | same | same | same | false | same | same | same | same | same | same | same | same | same |
| devicePixelRatio | 2 | same | 1 | same | same | 1 | same | 1 | 1 | same | same | same | same | same | same | same | same | same |
| inner | 1280x720 | same | same | same | same | same | same | same | same | same | 1280x633 | same | same | 1280x633 | same | same | same | same |
| outer | 1280x807 | same | 756x556 | same | 756x556 | same | same | same | 1280x720 | same | 1280x720 | same | same | 1280x720 | same | same | same | same |
| screen | 1512x982 avail 1512x876 depth 30 | same | 800x600 avail 800x600 depth 24 | same | 800x600 avail 800x600 depth 24 | 800x600 avail 800x600 depth 24 | same | 800x600 avail 800x600 depth 24 | 800x600 avail 800x600 depth 24 | 1512x982 avail 1512x877 depth 30 | 400x300 avail 400x300 depth 24 | same | same | 400x300 avail 400x300 depth 24 | same | 756x491 avail 756x491 depth 30 | same | 756x491 avail 756x491 depth 30 |
| darkScheme | true | same | same | same | same | false | false | same | false | false | same | same | same | same | same | same | same | same |
| webglRenderer | ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, Unspecifie | same | same | same | same | same | same | same | ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0 | same | same | same | same | same | same | same | same | same |
| hevc | probably | same | same | same | same | same | same | same | no | same | same | same | same | same | same | same | same | same |
| widevine | true | same | false | false | false | false | false | false | false | false | same | same | same | same | same | same | same | same |
| notifications | default | same | same | same | same | same | same | same | denied | same | same | same | same | same | same | same | same | same |

Setups: A = A today: playwright-mcp + own Chrome per agent; B = B option 1: playwright-mcp --cdp-endpoint --isolated, one Chrome; C = C option 2: prototype, one Chrome, context per chat; D = D shared Playwright: one Playwright process, one Chrome over a pipe, context per chat; M = M = D serving @playwright/mcp's own tools on each chat's context.
