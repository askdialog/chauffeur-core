# An automation proposes a change; the pull request exists only after a yes

- **Date:** 2026-12-27
- **Status:** accepted

## Context

A run of a routine works while nobody watches. Told to fix what it finds, it opened a pull request each time: work done and tests run for a change the user might not want, one more review to do, and nothing that said which finding was worth it. Its question, if it asked one, was a sentence at the end of a conversation.

## Decision

Mockup A10 validated by Justin 2026-12-27, with the rule "an automation proposes, you decide":

- A run that finds a change to the code worth making **proposes** it: what it found, how it knows, why it matters, what it would change, what it did not check, and one question. The user answers in their Inbox: yes, no, or later. No pull request exists before the yes; with it, the run makes the change and opens the pull request.
- **Exception:** a change that only touches documentation or translated texts, or only adds tests, goes out without asking.
- **One change at a time:** the next run waits until the answer has reached the one that proposes.

## Consequences

- The run's agent has two tools, the same for Claude, Codex and Vibe: `propose_change`, and `record_answer` for an answer given in the chat rather than in the Inbox. The daemon takes the second only once the user themselves wrote in that chat since the proposal, so that neither the run nor another agent writing there says yes for them. Proposed again before an answer, a change replaces the one that waits; an answer names the proposal it is for, in the CLI too.
- An answer that cannot reach the run, or that a stopped daemon left on its way, is taken back: the change waits again.
- Until the yes, a guard refuses `git push`, the commands and the tools that open or merge a pull request, and pushes to a base branch. It reads the files the commits change to tell the exception; a test that loses lines, and what tells agents how to work (`CLAUDE.md`, `AGENTS.md`, skills), are not in it, and a command that commits and pushes at once is asked to do it in two. It covers the chats and child workspaces an agent starts for the run as well, which propose nothing themselves; not those the user makes there. As the guard of a review's fix, it is a rail on what the agent writes, not a sandbox: a script that pushes by itself is not seen, nor are the MCP tools of Codex.
- The user writing in a run's chat directs its agent themselves, and lifts the guard, unless a proposal waits there: only an answer settles it. A new proposal puts the guard back, whatever let an earlier change out.
- A no undoes what the run wrote for the change, if anything, and every later run is told what was answered, with the user's word, so as not to propose it again.
- A proposal counts as an agent waiting for the user: in the Dock's number, and in the notifications of a routine that otherwise keeps quiet. It shows in the Inbox, in the routine's view and in `chauffeur routine show`; `chauffeur routine decide` answers it. Only the user does: never an agent.
- Existing routines follow the rule from the update on, whatever their prompt says. Reports, tickets and messages are not concerned.
- Not done: proposing from a worker in the cloud, where routines do not run.
