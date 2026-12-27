# Linear Map: an official extension that shows Linear projects and their agents as trees

- **Date:** 2026-12-16
- **Status:** proposed (asked by Benjamin 2026-12-16; awaiting Justin); how the sidebar comes back superseded by [sidebar-rail](sidebar-rail.md)

## Context

A workspace's tickets are a flat row of chips in its header: no project, no milestone, no blocking relation, and nothing tells which agent works on which ticket. Benjamin asked for a graphical view to attach Linear projects and tasks to agents and to follow them, designed in a design chat (20 screens), delivered as an official extension beside Database and Office rather than in Core, so that it can be turned off and released on its own.

## Decision

Proposed by Benjamin 2026-12-16, to be settled with Justin:

- **A third official extension, `linear_map` ("Linear Map").** Its global view replaces the main area and folds Core's sidebar while it shows; its "Workspaces" button and ⌘B bring the sidebar back and close it. It opens from the sidebar's footer and with ⇧⌘L. Its workspace view, "Agent context" (⌥⌘8), sits beside Chat, Diff, Files and Board.
- **Live**, in two modes. Overview: each pinned project is a horizontal tree, the project the root, its milestones as rows, its tasks as blocks with their sub-issues inside, the blocking wires filling as the Board advances; one chat on the right, the selected task's or project's. Multitasks: one column per pinned project or task, chat first, three at 1440 px and the next folded on the right edge. The Pinned menu orders projects and tasks (⌘1–⌘9); "N need you" lists the tasks of every project whose agent waits for an answer, by Linear priority. A task without a project is pinned on its own with its chat (one task, one chat).
- **Tasks**: the team's projects with their progress and agents, each unfolding on the tasks ready to start. "Start ready" creates one workspace and agent per ready task, children of the project's agent workspace. "New task" and "New project with an agent" start an agent that uses the create-ticket, grill-project, create-project and split-milestone skills: the map itself never writes to Linear.
- **Linear stays read-only but for In Progress.** Core reads Linear for the map (`linear.projects`, `linear.project`, `linear.issues`) with the user's key; starting a task creates its workspace, which moves its ticket to In Progress under the existing setting. Writing anything else (states, comments, criteria) needs its own decision.
- **Open source, released with its code, installed on click.** Its source is MIT in [askdialog/chauffeur-extensions](https://github.com/askdialog/chauffeur-extensions) (decided with Justin 2026-12-21). Proposed by Benjamin 2026-12-21: its signed releases are published there too, and no distribution bundles it; Settings › Extensions shows it with Install, and nothing installs it before that click, neither a bundled package nor an automatic update.
- **The engine owns only the map's state**: pins, each project's agent workspace, the display, and the last reading of Linear shown while Linear does not answer, in the extension's private SQLite through Core's storage broker. It never holds the Linear key.

## Consequences

- Core: `ExtensionId::LinearMap`, its registration and release key (`linear_map.pub`), the three Linear reads (client protocol 32), the `linear_map` global view state (`showLinearMap`, `leaveLinearMapFor`), the `agent_context` workspace view, the sidebar button and the `linear_map.show` and `view.agent_context` shortcuts.
- Its catalogue entry reads releases from `askdialog/chauffeur-extensions`, tagged `linear_map-v<version>` and signed there with `LINEAR_MAP_SIGNING_KEY`, and sets `installed_by_default: false`: a first launch records it as removed, so it shows Install and its views stay hidden until then. Database and Office keep `true`.
- The Agent context tab reads the workspace's `tickets.md` and its Board through Core's existing methods.
- Left for later: Linear writes beyond In Progress; a native menu item; the Office browser.
