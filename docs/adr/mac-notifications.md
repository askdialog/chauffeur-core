# Mac notification banners and Dock badge

- **Date:** 2026-12-13
- **Status:** accepted; what the Dock counts superseded by [inbox](inbox.md)

## Context

Several agents can work at once, including in the same workspace. A user reading one conversation can miss a question in another. A finished turn rarely needs an immediate response.

## Decision

As agreed with Justin, a Mac banner can appear outside the conversation in view, including when another workspace has focus. Clicking it opens its conversation, or the thread for a mention. A test banner is available in Settings. Users can disable all banners or choose among completed turns, questions and approvals, errors, and mentions and comments.

The Dock shows a dot for unread activity. A count takes precedence for conversations awaiting input, unread failures and unread mentions. Each conversation counts once. Reading a question leaves it counted until answered. The badge and its number can each be turned off. These controls start enabled.

## Consequences

The desktop keeps these preferences locally. Existing sound, session and routine preferences still apply. The badge follows the registry and the mentions list independently of banner delivery. Errors follow workspace read markers. A mention without a chat identifier counts by shared thread. The Linux tray and phone push settings stay independent.
