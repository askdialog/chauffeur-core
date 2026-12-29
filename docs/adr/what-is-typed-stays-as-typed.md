# What is typed stays as typed

- **Date:** 2026-12-29
- **Status:** accepted

## Context

macOS corrects the words of a web view as it does in its own apps, and the composer asked for it. A user reported it on 2026-11-24, with the words it proposes while one types: agents understand a misspelt word very well, and the ones it changes are mostly names it does not know, of a tool, a function or a branch. The message then says something else than what was typed.

## Decision

Decided with Justin 2026-12-29: Chauffeur never changes a word already typed.

## Consequences

- The composer and the fields written in one's own words (`proseFieldProps`: a first message, an answer, an instruction, a comment) turn corrections and proposed words off.
- On macOS, the app also turns off WebKit's own switch for corrections before its first web view, so that a field that forgot to say so is covered. A user who wants corrections turns them on from a field's right click, under Spelling and Grammar; the app then leaves them on.
- A misspelt word stays underlined, its corrections in the right click.
- Claude's guess at the next message, shown in the empty composer, does not change: nothing is typed yet.
- The pages of a share follow the browser they open in.
