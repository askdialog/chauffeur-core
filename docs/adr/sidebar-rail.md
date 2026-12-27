# The sidebar folds to a rail, which keeps what needs the user

- **Date:** 2026-12-27
- **Status:** accepted

## Context

⌘B hid the sidebar to leave its room to the page. Hidden, it said nothing any more: neither which agent waited, nor what was done, nor that an update was there or an account signed out. Open, it lists every workspace, most of them at rest: among eighty, those that say something are lost.

## Decision

Justin validated mockup A9, 2026-12-27:

- **Two states, not three.** The sidebar is open, or folded to a rail 56 px wide, which replaces hiding it. ⌘B goes from one to the other, and the app remembers. Whoever had the sidebar hidden finds the rail. The Office and the Linear Map still take the whole window, and give the sidebar back as it was.
- **The rail**, from top to bottom: unfold; the Inbox and its count, Automations and its red dot; a tile for each workspace that is pinned, waits for the user, works or was not seen, and for the one shown, in the sidebar's order; `+N` for the others; new workspace, search, Sharing and Settings. If the tiles do not fit, they scroll, and the rest stays.
- **A tile** has two letters of the workspace's name, its color as a bar on the left, and at its corner the meaning of its row's dot: amber when it waits for the user, a turning ring while it works, violet when not seen, red when it stopped on an error. Its tooltip gives the full name, its ⌘ number and what it is at in words, on hover and on keyboard focus. A right click opens the row's menu.
- **`+N` opens the whole sidebar over the page**, which does not move. Choosing a workspace, Esc or a click outside closes it.
- **⌘1–9 do not change**: they follow the open sidebar, whatever the rail shows.

## Consequences

- What the sidebar lists is the rule (`sidebarGroups`), and the rail only narrows it (`app/src/lib/rail.ts`): an automation's or a review's workspace has a tile when it has a row, once pinned. What waits in a folded section has a tile, without a ⌘ number. One whose archive failed keeps its tile until it is dealt with: nothing else on the rail tells of it.
- Nothing moves while the mouse is on the tiles or a menu is open: what comes, goes or is chosen waits until it leaves, and the counts of the Inbox and of `+N` tell meanwhile. A tile that came or went above would put another workspace under a second click. The mouse left there, a key typed in the page lets the tiles go; they are held again as the mouse moves or clicks.
- The sidebar over the page is the sidebar's own component. The page behind is out of reach until it closes, and the keyboard goes back to what opened it. A workspace's own shortcuts do nothing under it; the app's still act.
- What an agent finishes is read once its conversation is before the user, and only then: its workspace has its Chat view on screen, in either pane, with nothing over it (that sidebar, a page, the Office, the Linear Map, a brand's editor, a dialog, the search, anything full screen) nor in its place (a view that crashed). Until then it stays unread and notifies, in the neighbour an archive leads to as well. So a workspace left on its files or its terminal keeps its mark until its Chat view shows. In the Office, the chat open beside the scene is the one before the user.
- Reading and the Mac's banners share that answer (`conversationInFront`), and one place reads (`app/src/state/reading.ts`). What covers the window says so itself (`coverWindow`): a view added later that forgets to would have what comes behind it read unseen.
- A workspace chosen from the Linear Map with ⌘1–9 or the history leaves the map for it. An archive in the background closes nothing that is over the workspace.
- What the foot of the sidebar tells is written once, as a card (`FootCard`), which on the rail is its icon alone and opens the sidebar on the card. So whatever a card tells reaches who lives with the rail:

  | What | Beside the rail |
  |---|---|
  | an update to install, or a restart it waits for | its card's icon; a restart planned from the card happens whatever shows since, the Office and the Linear Map included |
  | an agent signed out | the agent's icon and a red dot, which lead to Sign in |
  | a daemon that is away | the banner above the page, as beside the open sidebar |
  | too much memory used, each cloud machine left on (by its name), notifications macOS blocks, Slack signed out, the offer to sign in | the card's icon |
  | an automation that could not start, a mention not read | the dot of Automations, the count of the Inbox |

- Three tiles at least show whole, down to the smallest window (900 × 560): the tiles give way first, then the notices scroll, with an arrow while there are more. The cards scroll in the sidebar too, whose list keeps a few rows: an icon always leads to its card, and `+N` to the list.
- The rail asks the daemon nothing of its own: the update and the agents' logins are followed for both states, and what only the open sidebar shows (pull requests, the machine kept awake) is not read. A conversation that streams draws no tile again.
- Left to the sidebar, one click away: the plans' usage and the MCP servers that chats lost (a chat's composer shows its own), the machine kept awake, a batch of transfers put in the background, the extensions and the archives. The Office and the Linear Map keep their shortcuts.
- Check for Updates… opens the folded sidebar over the page on the update's card rather than showing it for good ([update-from-the-menu](update-from-the-menu.md) stands otherwise). In the Linear Map, ⌘B leaves the map for the sidebar as it was, open or folded ([linear-map-extension](linear-map-extension.md)).
- The two letters pass over articles and prepositions, in French and in English, while another word is left: « Le filtre par prix » is FP. Tiles of the same two are told apart by their tooltip.
