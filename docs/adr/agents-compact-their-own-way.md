# Each agent compacts its chats its own way

- **Date:** 2026-12-27
- **Status:** accepted

## Context

Since 2026-10-15 a user could have their Claude and Codex chats compacted through Jev (TypeSafe), to keep the conversation word for word rather than a summary ([0008](0008-jev-compaction.md)). Justin saw a subagent start its work over after a compaction, and asked what Jev did to it. Measured on one machine, then replayed with Claude Code itself:

- Over 172 compactions, Jev removed 39,502 tool calls and cut 7. It kept none whole.
- **It erased what the user said while the agent worked**: 213 messages out of 240. Claude Code does not hand these to a plugin, so no plugin can keep them.
- It compacted subagents too. They write little, so they were left with their brief and a few sentences, and read everything again. In a small replay with the same rule, a subagent found 0 codes out of 8; with Claude Code's own compaction, 8 out of 8.

## Decision

Decided with Justin 2026-12-27: Jev leaves Chauffeur. Claude Code, Codex and Vibe each compact their chats their own way, when they decide or on `/compact`.

## Consequences

- The setting, `chauffeur jev` and the copy of the plugin are gone. The TypeSafe key saved through Chauffeur leaves the user's secrets at the first start; should that fail, the next start tries again.
- [0002](0002-explorations.md), [0006](0006-chat-transcript.md) and [saved-prompts](saved-prompts.md) name Jev in passing: what they say of it no longer holds, the rest does.
- A chat pauses while its agent writes the summary: 41 to 89 seconds for about 600,000 tokens, where Jev took less than one.
- A user's own install of the plugin in Claude Code stays out of Chauffeur's chats, which count on messages sent while the agent works. In their terminal, it runs as before.
- Readings of the context logged with Jev's threshold still open. A Claude chat then shows where Claude Code compacts.
