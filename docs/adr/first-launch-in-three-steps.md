# The first launch takes three steps, and ends on a first answer

- **Date:** 2026-12-28
- **Status:** accepted; its last step and "Getting started" also offer dictation since [dictation-where-one-writes](dictation-where-one-writes.md)

## Context

An empty Chauffeur, opened on 2026-12-27, stopped someone new three times. Two sign-ins, in two places: GitHub's in a card, the agent's as a red line at the foot of the sidebar, as if something had broken. "New workspace", the most visible button, opened with nothing connected: the repo picker showed what `gh` had answered, and the agent then said "Not logged in · Please run /login". And the first sentence was jargon ("one worktree per repo on one branch"). People who read a tutorial do no better than those who do not (Nielsen Norman Group, 70 people), so a tour was no answer.

## Decision

Direction and mockups W1 to W5 approved by Justin 2026-12-28:

- **Three steps, over the whole window**: your agent, your code, what to start with. Each shows first what is already on the computer, can wait ("Later") and is taken up where it was left, from an entry of the sidebar that goes once it is over.
- **Only an empty Chauffeur has them**: no workspace, archived ones included, and no default repo. Whoever updates never sees them. The daemon keeps where the user is.
- **The agent**: one is enough, and the button names it. A model of this computer, without an account, is folded.
- **The code**: GitHub's repos and the folders of this computer in one choice, two at most already checked, those worked in this week. The repos chosen become the default ones.
- **What to start with**: a question (an exploration), a change (a workspace), or past work from Claude Code, offered only when there is some. The example is ready to send. It ends in the conversation itself, not on a page that says it is ready.
- **What goes wrong** is said in the place of the line it concerns, with what to do; what was answered is folded, and the other lines stay usable: a sign-in that expired, an organization that blocks Chauffeur, an account without a repo, git missing.
- **"Getting started"**, a card beside the first conversation: notifications, the phone, Linear or Slack, a first automation. Each line goes once done, and the card closes for good. No tour.
- **"New workspace" with nothing connected** says what is missing with the same lines.

## Consequences

- `first_run.get` decides once, the first time it is asked, whether this Chauffeur has a first launch, and writes it: an app emptied later does not get one, nor does one whose database is older than the first launch. A first workspace, however made, ends the steps (past work, once all of it came); the card stays until it is closed or empty.
- `first_run.look` finds the clones of the home folder, five levels deep (`~/go/src/github.com/acme/web`), by what git keeps in them: git is not run, since on a Mac without it that opens Apple's installer. Desktop, Documents and Downloads are not opened, as macOS would ask the user about each: a clone there is found by a conversation Claude Code had in it, or chosen by the user, in the system's own window, which the daemon opens (`osascript`, else `zenity` or `kdialog`).
- The clone chosen is named in the settings for its repo alone, another owner's too (`[repos."<owner>/<name>"] path`), as the import from Claude Code now does: adding the folder it is in to the clone folders, as that import did, let another owner's clone there be taken for the main organization's repo of that name.
- What was checked, written and named in the steps is kept in the app, across "Later" and a restart, until the first workspace. A second window reads the step again when it comes to the front; nothing more keeps two of them in step.
- An address typed in a search of repos is never sent to the forge: it may hold a password.
- A folder with no remote can be worked on: its worktrees start from its own branch, without a fetch. Before, the default branch was taken for `main` and each creation warned that `origin` could not be reached.
- GitHub answers in part when an organization blocks GitHub CLI, through which Chauffeur goes, and `gh` then fails. The part it answered is now kept, in every repo list; before, one such organization hid every repo.

Chosen while building:

- The owner most of the chosen repos share becomes the main organization, which is no longer asked.
- An agent signed out shows in red in the sidebar, and is told of, only when it is in use (`AgentUsage.used`): one that ran a chat, and, after the first chat, the one new chats start on. Any other contradicted "one is enough". It is signed in from its line in "New workspace", or from the settings.
- The keyboard is on each step's button: ↵ three times goes from an empty Chauffeur to a first answer.
- Another GitHub account is added beside the first, which `gh` keeps, rather than signed out.
- Exclusion from Spotlight ([spotlight-exclusion-guided](spotlight-exclusion-guided.md)) is not one of the steps: it is suggested after the second workspace, as to users past their first launch, or on the welcome page once the steps are put off.
- Not done: past work from Conductor, which the CLI brings in ([conductor-import](conductor-import.md)); the choice of a simple view; the steps of a team's account.
