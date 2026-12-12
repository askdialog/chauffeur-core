# One shared Chrome for every chat's browser, with a context per chat

- **Date:** 2026-12-11
- **Status:** accepted

## Context

Browser QA agents were the largest memory users under Chauffeur. Each agent session started its own MCP servers, so N agents with the user's Playwright MCP meant N Chromes and N `node playwright-mcp` processes, about 3.7 GB per agent after a long session, the driver process growing on talkative pages. A study ([draft pull request #238](https://github.com/askdialog/chauffeur-core/pull/238), not merged) compared one Chrome per agent, one shared Chrome driven by each agent's own Playwright MCP, a Chrome driven by our own Rust over CDP, Rustwright, and a shared Playwright host owned by Chauffeur, for memory, isolation and render parity with the user's own Chrome.

## Decision

Decided with Justin 2026-12-11:

1. **A shared Playwright host owned by Chauffeur** (the study's option D), chosen over our own Rust/CDP driver (C) and Rustwright (not viable today: no isolated contexts nor snapshot with refs in its Rust API). One Chrome serves every chat, each chat in a browser context of its own.
2. **Behind a setting, off by default**: Settings › Agents › "Chauffeur browser for agents" (`agent_browser` in `settings.toml`). Justin turns it on first; the team later.
3. **When the setting is on, Chauffeur does not start the user's own Playwright MCP servers in its Claude and Codex sessions**, so that an agent never pays for two browsers. Outside Chauffeur their configuration is untouched: the user's `~/.claude` and `~/.codex` files are never edited, the servers are filtered out when each session starts.
4. **Logins kept from one session to the next** (asked by Justin, 2026-12-12): each chat's cookies and storage are saved in the daemon's data dir, in its workspace's folder (`~/.chauffeur/browser/<workspace>/<chat>/state.json`, the user's alone), and restored when the chat's context is recreated. Never shared between chats nor workspaces; deleted with the chat, with its workspace's archive, or by the agent's `browser_close`.

Decided with Justin 2026-12-12, on the open questions of the first pull request:

5. **The browser tools stay always loaded in Claude's prompts** (the `chauffeur` server's `alwaysLoad`) while the setting is off by default. **Open follow-up, to revisit before turning the setting on for the team:** their context cost (the descriptions of every browser tool in every Claude chat given the browser), against deferring them behind tool search, which needs a second in-process server and so names other than `mcp__chauffeur__browser_*`.
6. **The browser tools are allowed without a permission prompt, but `browser_file_upload`**: it can send any local file to a site, so it goes through the session's normal permission rules, as other sensitive tools do (Claude: no allow rule of the chat's, Claude Code's mode decides; Codex: Chauffeur asks the user, but in bypass mode, Always allow holding for the chat; Vibe: the mode decides, as for other MCP tools). A design chat, which never asks, is left as it was.

The study's four conditions are required:

1. The host runs in its own process, launched from the sidecar's binary (`chauffeur-sidecar browser-host`, `playwright-core` compiled in by `bun build --compile`), not Node.
2. It launches the user's installed Google Chrome with the parity configuration (no forced sRGB, no emulated color scheme, the real Chrome binary, `navigator.webdriver` false), driven over a pipe: no remote-debugging port opens on the machine.
3. Console and network are captured through each page's own CDP session into bounded buffers of our own (200 entries each), never through Playwright's `console` and `request` events, which keep an object for every event while the page lives.
4. No tool acts on the whole browser: every tool is scoped to the calling chat's context; nothing like Playwright MCP's `browser_run_code_unsafe`.

## Consequences

- The tools are `mcp__chauffeur__browser_*`, served by the sidecar as Chauffeur's other tools: Claude's in-process MCP server (loaded with Chauffeur's other tools, allowed by the chat), Codex's dynamic tools (images as data URLs). Their names and inputs follow Playwright MCP's: navigate and back, snapshot (Playwright's aria snapshot with refs), click, type, fill form, press key, select, hover, wait for, screenshot, evaluate (in the page), console messages, network requests and one request's detail, tabs (the chat's own), file upload, dialogs, drag, drop of local files, resize, media emulation on demand, find by role or text, save as PDF, close. Downloads and PDFs land in the chat's own folder under the daemon's data dir (`~/.chauffeur/browser/<workspace>/<chat>/downloads`, made by the daemon), never the user's Downloads; the tool says where. The folder is emptied when the chat's context closes, removed when the chat is deleted or its workspace archived.
- A Claude, Codex or Vibe chat of a workspace gets them; an exploration's chat does not (its network stays GitHub's). A design chat's `headless-browser` runs on the same host too, one context per design chat, under the same name (the design instructions are unchanged); the user's own Playwright stays in design chats, to show an interaction on their screen. With the setting off, design chats keep their own `npx @playwright/mcp` server. Vibe gets them from the sidecar's MCP server for Chauffeur's tools, and leaves the user's Playwright servers out through `VIBE_MCP_SERVERS` in its session's environment: a disabled copy of each, which Vibe's environment layer ranks above the user's and project's `config.toml` and never starts. Without a Chrome on the machine the chat keeps the user's own browser tools.
- Claude Code leaves the user's Playwright servers out through flag-tier `deniedMcpServers` (by name: those named so, or whose command or URL runs `@playwright/mcp`, from `~/.claude.json`, the folder's local servers and the repos' `.mcp.json`) and `enabledPlugins` (a Playwright plugin); Codex through the thread's `mcp_servers.<name>.enabled = false`. A Codex thread keeps the tools it started with: one resumed without the browser's keeps the user's Playwright; one given them before the setting was turned off is told the browser is off.
- Console and network include the iframes of other sites, which run in processes of their own: each gets a CDP session of its own as soon as Playwright attaches it, feeding the chat's same buffers (what such an iframe does in its first milliseconds, before that, is not seen).
- When the user interrupts the turn, a browser call still running answers at once that it was cancelled, and the host stops waiting on it: the turn never hangs on the browser, and the chat's next call goes on from the page as it then is.
- After an action, a tool gives only what changed in the tab's snapshot since the one the agent last saw (the changed run of lines, where it sits), when that is shorter than the whole; `browser_snapshot` always gives the whole.
- Chrome starts at the first browser tool call of any chat and stops five minutes after the last context closed (the host process exits, which gives its memory back). A chat's context opens at its first call and closes when its session closes, idle close and archive included. A Chrome that crashes is started again at the next call, and each chat that had pages is told they are gone; so is a host that died. Chrome runs headless, in a temporary profile; a chat's context starts with its own saved logins (decision 4), none at its first use.
- Debug mode's `resources.log` shows the host and its Chrome as `browser`, apart from the sidecar.
- Left for later: idle-page hygiene of renderers, headless parity of the screen's scale and size (`--screen-info`).
