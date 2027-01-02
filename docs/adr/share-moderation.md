# Private reports and local control of shared links

- **Date:** 2027-01-01
- **Status:** accepted

## Context

Justin asked for a way to handle reports before offering the share service to everyone. The operator must be able to end access to a hosted copy while keeping existing links and sign-ins working.

## Decision

An operator may provide a contact address, terms and privacy links. Signed-in readers can report a share privately to that contact, within a per-account limit. Only local commands list reports, remove links, block accounts and unblock accounts. The author sees a service stop and a contact, never a report or its author.

Sign-out and account switching end the current browser session and cancel pending sign-in links. Blocking also stops its shares and denies access. Unblocking allows new sign-ins and new links only.

## Consequences

The service keeps reports separate from the shared copy. It checks signed sessions against a generation per account, starting at zero for existing cookies. Running pages receive access changes over their existing sockets. The share protocol keeps its existing refusal and version. Removing an online copy cannot recall files already downloaded.
