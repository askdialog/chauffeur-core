### Whole process tree (GB of RSS; mean, then each run)

| Setup | Agents | Peak | Steady (all contexts open) | Released by closing 1 agent | CPU time (s) | Agent startup (s) | Scenario (s) | Failed steps |
|---|---|---|---|---|---|---|---|---|
| A | 2 | 3.68 (3.67 / 3.70) | 3.50 (3.32 / 3.68) | 1.77 (1.70 / 1.84) | 45 (47 / 43) | 1.4 | 28.8 | 0 |
| B | 2 | 3.53 (3.40 / 3.67) | 3.39 (3.39 / 3.39) | 1.35 (1.35 / 1.36) | 49 (50 / 48) | 1.3 + 0.3 once | 28.8 | 0 |
| C | 2 | 2.58 (2.55 / 2.61) | 2.45 (2.45 / 2.45) | 0.96 (0.96 / 0.95) | 20 (20 / 21) | 1.7 + 0.4 once | 14.7 | 0 |
| A | 4 | 7.17 (7.39 / 6.96) | 7.02 (7.38 / 6.66) | 1.96 (1.97 / 1.95) | 99 (94 / 105) | 2.0 | 32.4 | 0 |
| B | 4 | 5.98 (5.80 / 6.16) | 5.87 (5.58 / 6.16) | 1.59 (1.50 / 1.68) | 128 (134 / 122) | 1.6 + 0.2 once | 35.7 | 0 |
| C | 4 | 4.42 (4.55 / 4.29) | 4.01 (4.01 / 4.01) | 0.83 (0.81 / 0.86) | 39 (41 / 38) | 1.9 + 0.5 once | 17.0 | 0 |

### 4 agents, memory read as physical footprint (GB, one run each)

| Setup | Peak | Steady | Released by closing 1 agent | Chrome renderers (steady) | MCP servers (steady) | Rest of Chrome (steady) |
|---|---|---|---|---|---|---|
| A | 5.68 | 4.46 | 1.47 | 2.55 | 1.23 | 0.67 |
| B | 4.87 | 3.65 | 0.94 | 2.15 | 1.16 | 0.33 |
| C | 4.03 | 2.27 | 0.50 | 1.92 | 0.01 | 0.33 |

### Steady RSS by process kind (MB, mean of runs)

| Setup | Agents | chrome browser | chrome gpu | chrome network | chrome other helper | chrome renderer | node playwright-mcp | prototype broker | prototype shim | processes (peak) |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 2 | 418 | 223 | 190 | 81 | 2079 | 595 | – | – | 22 |
| B | 2 | 253 | 134 | 132 | 47 | 2267 | 637 | – | – | 21 |
| C | 2 | 238 | 125 | 129 | 42 | 1965 | – | 7 | 6 | 20 |
| A | 4 | 835 | 461 | 375 | 166 | 4175 | 1178 | – | – | 46 |
| B | 4 | 276 | 123 | 156 | 47 | 4177 | 1227 | – | – | 34 |
| C | 4 | 266 | 129 | 183 | 43 | 3463 | – | 8 | 12 | 32 |

### CPU time by process kind (s, mean of runs, 4 agents)

| Setup | chrome browser | chrome gpu | chrome network | chrome other helper | chrome renderer | node playwright-mcp | prototype broker | prototype shim |
|---|---|---|---|---|---|---|---|---|
| A | 16.6 | 7.2 | 3.5 | 0.2 | 61.6 | 6.3 | – | – |
| B | 38.0 | 5.7 | 3.3 | 0.1 | 55.2 | 21.6 | – | – |
| C | 6.4 | 3.8 | 2.4 | 0.2 | 26.5 | – | 0.1 | 0.0 |

### Soak: one agent, MCP server and browser RSS (MB) as tool calls add up

| Setup | Tool calls | MCP server(s) at start | at end | Chrome (all) at start | at end |
|---|---|---|---|---|---|
| A | 440 | 194 | 369 | 1039 | 1177 |
| B | 440 | 214 | 86 | 1281 | 535 |
| C | 440 | 7 | 6 | 1010 | 580 |

### One agent left on a talkative dev page (200 console lines and 10 requests a second), MCP server memory (MB)

| Setup | Metric | after 1 min | after 3 min | after 6 min | whole tree after 6 min |
|---|---|---|---|---|---|
| A | RSS | 70 | 138 | 146 | 420 |
| B | RSS | 367 | 631 | 731 | 1548 |
| C | RSS | 3 | 5 | 5 | 569 |
| A | footprint | 344 | 662 | 749 | 934 |
| B | footprint | 350 | 656 | 726 | 968 |

### Isolation between two agents on one browser

| Check | B (option 1, --cdp-endpoint, default context) | B (option 1, --cdp-endpoint --isolated) | C (option 2 prototype) |
|---|---|---|---|
| agent 2 is logged out (HttpOnly cookie) | **FAIL** | pass | pass |
| agent 2 does not see agent 1's script cookie | **FAIL** | pass | pass |
| agent 2 does not see agent 1's localStorage | **FAIL** | pass | pass |
| agent 2 does not list agent 1's tab | pass | pass | pass |
| agent 2's tools cannot reach agent 1's cookies through the browser | **FAIL** | **FAIL** | pass |
| agent 2 keeps working after agent 1's page crashed | **FAIL** (failed: browser_navigate: ### Error Error: browserBackend.callTool: net::ERR_ABORTED; maybe frame was detached? Call log:) | pass | pass |
| agent 2 keeps working after agent 1's MCP server was killed | pass | pass | pass |
| agent 1's pages are closed once its server is gone | pass | pass | pass |

Setups: A = A today: playwright-mcp + own Chrome per agent; B = B option 1: playwright-mcp --cdp-endpoint --isolated, one Chrome; C = C option 2: prototype, one Chrome, context per chat.
