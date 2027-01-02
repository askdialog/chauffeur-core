# A shared service with a storage allowance for outside accounts

- **Date:** 2027-01-01
- **Status:** accepted

## Context

The public edition can be configured with a share service. The operator wants to serve both desktop editions on the same hosts while keeping capacity for the team and its phone relay.

## Decision

On 2027-01-01 Justin chose one service, machine and address for both editions. This changes the separate host and expiry prerequisites in [sharing-hidden-without-a-service](sharing-hidden-without-a-service.md). Expiration remains undecided. It qualifies the isolation promise in [phone-for-everyone](phone-for-everyone.md) for sharing on the team relay host. The public phone relay itself stays separate. The operator can add a second desktop OAuth client and set a combined storage allowance for owners outside the configured member domain. The operator can also lower the number of invitation emails each outside owner can send per day. All three settings are optional. The user's own verified Google Workspace domain determines whom they may invite as a group.

Idle desktop connections leave transfer capacity available to other users. The service streams files and chat history and budgets large transfers by account and across outside accounts. Hosted design manifests and discussions have size limits independent of the desktop. Existing discussions remain readable. Owners and guests see write refusals and can still reduce a discussion. Sign-in links and invitations have separate owner budgets and share the overall mail allowance.

On 2027-01-02 we separated reads of member shares from the shared outside transfer budget. Uploads use temporary files. Bounded queues let a slow reader reconnect to the current copy. Under container memory pressure the service reserves new requests for members and their shares, then releases older outside connections if needed. These decisions keep the existing wire format. Workspace pages wait for the service to echo a contribution before clearing the draft.

## Consequences

The service uses the same content counters as the existing account limit. Members keep the remaining space subject to the existing disk reserve and per-share limit. Both editions use the same service configuration format and share protocol. No host is built into Core. The container keeps its existing CPU and memory limits. Both groups share a disk, network and web server. Heavy use can delay team shares and phone traffic. Monitor their response times and available storage before raising the allowance.
