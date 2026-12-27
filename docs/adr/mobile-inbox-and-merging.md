# The phone answers what waits, and merges a pull request that is ready

- **Date:** 2026-12-27
- **Status:** accepted

## Context

The phone listed workspaces: what waited for the user was to be looked for in them. A pull request ready to be merged waited for the Mac, or for GitHub's own app, which knows nothing of the workspace. [Focused mobile navigation](mobile-focused-navigation.md) had left out both a global inbox and any management of GitHub.

## Decision

Mockups M1, M2, P2 and M4 validated by Justin 2026-12-27, with the rule "put a change online from the phone, if its checks are green":

- The phone opens on its **Inbox**, worked out from the same rules as the Mac's ([The Inbox](inbox.md)): a permission, a question or a proposal is answered there, and an item is put off for both.
- It shows the **automations**, the last result of each and what holds one up, and the **tasks** of a workspace.
- It **merges a pull request** once the user has read what it changes: one at a time, at the commit the phone showed, and only when nothing stands in its way.

## Consequences

- The mobile host forwards six more reads: what a conversation says and asks (`workspace.wait`, which never waits here), the automations, a workspace's board and pull requests, and one pull request's description, size and checks (`pr.describe`).
- It forwards one more write, `pr.merge_ready`, with exactly one pull request and what the phone showed of it: its number, its target and its last commit. The daemon reads it again and refuses one that changed since, a draft, one without a check that passed or with one that failed or runs, one that needs a review or was asked for changes, one in conflict, one stacked on another, and one into a branch that ships (`production`, `prod`, `release`, `gh-pages`), whatever its workspace started from. The forge refuses a branch that moved on in between.
- `pr.merge_ready` is a method of its own, not options of `pr.merge`: a daemon too old to hold a merge to all that would have ignored the options and merged. `pr.merge` stays the Mac's, unchanged: there, the forge decides.
- `pr.describe` says what stands in the way before the user presses anything, from the same reading: the phone never works it out by itself.
- A pull request is told as merged once the forge says so, whatever its command said: one taken in a merge queue, or not confirmed, is told as such (`pending`), and one merged as the connection dropped is merged. `pr.describe` says where a merge stands (`merging`), so that a phone which lost the answer knows whether to ask again: none is under way, this daemon's is, or the forge holds it until it may. A second merge of one under way is refused.
- The daemon leaves the instructions and the file of an automation out of the phone's answers, and refuses in words one too large for the session. The phone subscribes to one conversation or one workspace, never to the registry, whose events carry both.
- A repository without checks is merged from the Mac: nothing tells the phone the change is sound.
- Still the Mac's: opening a pull request, running, pausing or editing an automation, changing the board. Mentions stay out of the phone's Inbox: they lead to a shared design, which has its own page.
