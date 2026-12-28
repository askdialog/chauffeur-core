# Settings in nine pages without tabs, what few people change folded

- **Date:** 2026-12-28
- **Status:** accepted

## Context

Settings had 7 groups, 24 tabs, 152 controls and about 2,450 words. Someone who came to change one
thing read a page about several; nothing told them what they had changed before, nor how to go
back; what had stopped working, such as a refused key, showed nowhere in it; and the search knew
the technical names only. Chauffeur 1.0.0 is for a colleague who installs it alone.

## Decision

Decided with Justin on 2026-12-28, on mockups. It replaces the navigation of
[settings-navigation-and-model-defaults](settings-navigation-and-model-defaults.md); the default
models that decision settled do not change.

- Nine pages and no tab: Essentials, Agents & models, Code, Connections, Instructions,
  Notifications, Appearance & keyboard, This Mac, About.
- Essentials says where everything stands, in eight lines at most, and is enough nearly always.
  What waits for the user comes first, such as a refused key or an agent signed out.
- Advanced, folded at the foot of each page, says how many settings it holds and how many of them
  are modified.
- What the user changed shows: a mark, "Back to …" with the first value, and a Modified filter. The
  first values come from the daemon, never from a second list in the app.
- Search opens the right page, unfolds Advanced and shows the setting. It knows everyday words as
  well as technical names.
- Each setting is said in one short sentence.
- No setting is lost, and the links there were lead to the right place.
- Notifications have three ready choices of the events that exist, Calm, Balanced and Everything;
  another choice says Custom. Choosing by event is under Advanced.
- The daily and weekly reviews are set on their page, in Automations; Settings keeps a line that
  leads there. Brands stay in Instructions, under Advanced, as long as a team has no space of its
  own. There is no choice of theme: the app has no light one.

Chosen while building:

- Calm tells of an agent that waits, Balanced of a failure, a mention or a comment too, Everything
  of each finished turn too. Everything stays the default.
- What takes more than a line, such as a key, a list of repos or the shortcuts, opens in the page's
  place, with a way back.
- What the user makes their own has no first value: the default model, favorites, accounts, keys,
  code folders, the main organization, machines, instructions, saved messages, brands.
- The events that notify and the Dock badge are the device's own preferences, which the daemon does
  not hold: their first values are the ones the app starts them with.
- "Back to" writes the first value as any change does. For the sub-workspaces' models it turns them
  off and keeps the rules.
- Durations, sizes and percentages are chosen among the usual ones. Another value written in
  `settings.toml` shows and stays.
- The Dock badge is one choice, the number, a dot or nothing, in place of two switches.
- Extensions keep a window of their own, from the sidebar's button; a line of Connections leads
  there.
- What waits for the user is what is refused, not what does not answer: Linear refusing its key fails
  with `UNAUTHORIZED`, and GitHub or GitLab out of reach says `unanswered` rather than no account.
  Never connected, or disconnected by the user, they do not wait. The app asks when a page that says
  it opens, never in the background; until it knows, no line says disconnected nor offers to add or
  connect.
- Changes go to the daemon one after the other, and a control stays on meanwhile: one switched off
  loses the keyboard. A change that keeps part of a setting (the reviews', the shortcuts, the rules
  of the sub-workspaces) starts from what the daemon holds then, as another window may have changed
  it.
- Models are chosen with the composer's picker, in place of lists of its own: Tab reaches its effort
  and speed, and it gives the keyboard back to its button.

## Consequences

- One list, `app/src/lib/settings.ts`, says which settings there are, where, in which words they are
  found and how each goes back. A new setting goes there first: without a line drawn for it on its
  page, the app does not type.
- `settings.get` also gives the settings as they are on the first day (`defaults`), a
  distribution's own values included. An app newer than its daemon gets none and marks nothing.
- The former tabs' and controls' names stay understood by `openSettings`, for the links of the app,
  its menus and its cards. A test holds the former list and where each went.
- A first value that changes in a later version shows as modified to who went back to the former
  one, which their file holds.
- Measured alike on the same installation: 9 pages, no tab, 46 controls and 366 words in all; 84 and
  737 with every Advanced unfolded.
