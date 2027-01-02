# A shared service with a storage allowance for outside accounts

- **Date:** 2027-01-01
- **Status:** accepted

## Context

The public edition can be configured with a share service. The operator wants to serve both desktop editions on the same hosts while keeping capacity for the team and its phone relay.

## Decision

On 2027-01-01 Justin chose one service, machine and address for both editions. This changes the separate host and expiry prerequisites in [sharing-hidden-without-a-service](sharing-hidden-without-a-service.md). Expiration remains undecided. It qualifies the isolation promise in [phone-for-everyone](phone-for-everyone.md) for sharing on the team relay host. The public phone relay itself stays separate. The operator can add a second desktop OAuth client and set a combined storage allowance for owners outside the configured member domain. The operator can also lower the number of invitation emails each outside owner can send per day. All three settings are optional. The user's own verified Google Workspace domain determines whom they may invite as a group.

Idle desktop connections leave transfer capacity available to other users. The service streams files and chat history and budgets large transfers by account and across outside accounts. Hosted design manifests and discussions have size limits independent of the desktop. Existing discussions remain readable. Owners and guests see write refusals and can still reduce a discussion. Sign-in links and invitations have separate owner budgets and share the overall mail allowance.

On 2027-01-02 we separated reads of member shares from the shared outside transfer budget. Uploads use temporary files. Bounded queues let a slow reader reconnect to the current copy. These decisions keep the existing wire format. Workspace pages wait for the service to echo a contribution before clearing the draft.

The same day Justin settled what happens when the container runs short of memory. Only a verified identity, a member's or that of a guest named on a member's share, is never cut: naming such a share in the address gives no right, and a screen's address, which its author's code can read, proves its reader on a member's share alone. The page, its script, its configuration and the sign-in stay open but may be cut. From 65% of the limit everyone else waits, and after three seconds connections close, unfinished requests without such an identity first, the oldest first. Someone unknown sends 16 KiB at most, within ten seconds. The service measures only the memory the kernel cannot take back, gives back what it freed, and takes large messages in pieces, the team's included. The container gets 768 MiB, twice as much, and every protection also holds at 384 MiB.

The same day Justin gave the notes of an outside owner's share a limit, 16 MB together, of which 1 MB for their names. Past it guests keep the notes they have, the chats stay live, and the owner reads in the app how much the notes take and what to do. A member's share has no such limit: notes are read a page at a time, in the same memory however many they are. Long discussions are read in turn: members and their guests may wait, and are never refused. A deployment changes only the settings it is given: clearing one takes an empty value. Members are known from their sign-ins, and at the first start from the shares already opened to their team.

## Consequences

The service uses the same content counters as the existing account limit. Members keep the remaining space subject to the existing disk reserve and per-share limit. Both editions use the same service configuration format and share protocol. No host is built into Core. The container keeps its CPU limit. A flood fills memory faster than it is measured, so requests still arriving from outside the team also share an eighth of the limit, those of someone unknown giving way first. Both groups share a disk, network and web server. Heavy use can delay team shares and phone traffic. Monitor their response times and available storage before raising the allowance.
