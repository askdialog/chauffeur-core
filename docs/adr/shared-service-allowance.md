# A shared service with a storage allowance for outside accounts

- **Date:** 2027-01-01
- **Status:** accepted

## Context

The public edition can be configured with a share service. The operator wants to serve both desktop editions on the same hosts while keeping capacity for the team and its phone relay.

## Decision

Justin chose one service and one set of links. The operator can add a second desktop OAuth client and set a combined storage allowance for owners outside the configured member domain. The operator can also lower the number of invitation emails each outside owner can send per day. All three settings are optional. The user's own verified Google Workspace domain determines whom they may invite as a group.

## Consequences

The service uses the same content counters as the existing account limit. Members keep the remaining space subject to the existing disk reserve and per-share limit. Both editions use the same service configuration format and share protocol. No host is built into Core. The container keeps its existing CPU and memory limits.
