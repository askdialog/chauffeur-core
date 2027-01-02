# Architecture decision records

One file per decision settled with Justin: what was decided, when, why, and what follows from it. [`SPEC.md`](../SPEC.md) stays the reference for how Chauffeur behaves; an ADR records the decision behind a behaviour.

The first 38 ADRs were extracted from `SPEC.md` on 2026-10-29: each groups the dated decisions of one subject ("decided with Justin", "approved by Justin", "asked by Justin" and the like), and their Decision section copies the SPEC's text word for word. Ideas still proposed or awaiting Justin (the composer's live code preview, parts of the Office) have no ADR.

## Writing one

A new decision settled with Justin gets an ADR, in the same PR as the change it allows:

1. Name it by a short slug, without a number: `docs/adr/<slug>.md`. ADRs 0001 to 0053 keep their numbers; new ones have none, so parallel pull requests never compete for the same one ([adrs-named-by-slug](adrs-named-by-slug.md)).
2. Fill in the sections below. The Decision is the decision as agreed, with its date and who asked for it ("asked by a user, decided with Justin 2026-11-02"); do not soften or widen it.
3. If the behaviour changes, update `SPEC.md` too, citing the ADR (`see docs/adr/<slug>.md`), so that the SPEC keeps describing Chauffeur as it is.
4. Run `.github/scripts/adr_index.py` and commit the index it writes below. Do not edit the index by hand: CI fails when it is stale.

```markdown
# <The decision, as a title>

- **Date:** YYYY-MM-DD
- **Status:** accepted

## Context

What made a decision necessary: the problem, the constraint, who asked. Two to five lines.

## Decision

What was decided, as agreed.

## Consequences

What follows: what the code must and must not do, what it costs, what is left for later.
```

A decision that replaces an earlier one is a new ADR. The earlier one keeps its text, and only its status changes: `superseded by [<slug>](<slug>.md)`.

## Index

<!-- index -->

| Decision | Date | Status |
|---|---|---|
| [0001. Chauffeur V1: one workspace across several repos](0001-v1-scope.md) | 2026-10-13 | accepted |
| [0002. Explorations: read-only workspaces at the base branch](0002-explorations.md) | 2026-10-14 | accepted |
| [0003. Questions, permission requests and Always allow](0003-questions-and-permissions.md) | 2026-10-14 | accepted |
| [0004. Pull requests, merging and archiving](0004-pull-requests-merging-and-archiving.md) | 2026-10-14 | accepted |
| [0005. Creating and naming a workspace](0005-creating-and-naming-a-workspace.md) | 2026-10-15 | accepted |
| [0006. What a chat's transcript shows](0006-chat-transcript.md) | 2026-10-15 | accepted |
| [0007. Resuming cut turns and closing idle sessions](0007-resuming-chats-and-idle-sessions.md) | 2026-10-15 | accepted; a routine's run whose agent never started is started again without the user, by [a-run-says-what-it-did](a-run-says-what-it-did.md); a question stays open and its answer starts the agent again, by [a-question-outlives-its-agent](a-question-outlives-its-agent.md) |
| [0008. Compaction through Jev](0008-jev-compaction.md) | 2026-10-15 | superseded by [agents-compact-their-own-way](agents-compact-their-own-way.md) |
| [0009. Settings window, appearance and defaults](0009-settings.md) | 2026-10-15 | accepted |
| [0010. Plan usage, lost logins and broken MCP servers](0010-plan-usage-logins-and-mcp-servers.md) | 2026-10-15 | accepted |
| [0011. Sidebar order, sections, child folding and notification sounds](0011-sidebar.md) | 2026-10-16 | accepted |
| [0012. Composer: steering, permission mode, drafts and prompt suggestions](0012-composer.md) | 2026-10-16 | accepted |
| [0013. Background tasks and subagents in a chat](0013-background-tasks-and-subagents.md) | 2026-10-16 | accepted; the sidebar showing a workspace idle while a background subagent works superseded by [running-tasks-show-the-workspace-working](running-tasks-show-the-workspace-working.md) |
| [0014. Linear tickets attached after creation](0014-linear-tickets-after-creation.md) | 2026-10-16 | accepted |
| [0015. Attachments and the images agents look at](0015-attachments-and-images.md) | 2026-10-16 | accepted |
| [0016. Keeping the machine awake while agents work](0016-keep-awake.md) | 2026-10-17 | accepted |
| [0017. Chat tabs and forks](0017-chat-tabs-and-forks.md) | 2026-10-18 | accepted |
| [0018. Design chats and their canvas](0018-design-chats.md) | 2026-10-18 | accepted |
| [0019. Workspace view, terminal tabs and run scripts](0019-workspace-view-terminals-and-run-scripts.md) | 2026-10-18 | accepted; the Processes view superseded by [run-button-replaces-processes](run-button-replaces-processes.md) |
| [0020. Codex in a multi-repo workspace](0020-codex-in-a-multi-repo-workspace.md) | 2026-10-18 | accepted |
| [0021. The daemon's commands refused from inside a workspace](0021-daemon-commands-from-inside.md) | 2026-10-18 | accepted |
| [0022. Keyboard shortcuts, custom bindings and workspace history](0022-shortcuts-and-navigation.md) | 2026-10-18 | accepted; the Processes view's key gone with it ([run-button-replaces-processes](run-button-replaces-processes.md)); ⌘D, reserved here, is dictation's by default ([dictation-where-one-writes](dictation-where-one-writes.md)) |
| [0023. Mobile companion, relay and pairing](0023-mobile-companion.md) | 2026-10-18 | accepted; one saved Mac superseded by [several-macs-on-the-phone](several-macs-on-the-phone.md) |
| [0024. Repos the agent proposes to add](0024-repos-the-agent-proposes.md) | 2026-10-19 | accepted |
| [0025. Subagent chats through `delegate`](0025-subagent-chats.md) | 2026-10-19 | accepted |
| [0026. Files tab: media, Finder and HTML preview](0026-files-tab.md) | 2026-10-19 | accepted |
| [0027. Cloud workspace handoff scope](0027-cloud-workspace-handoff-scope.md) | 2026-10-19 | accepted |
| [0028. Mobile store preparation](0028-mobile-store-preparation.md) | 2026-10-20 | accepted |
| [0029. Comments on design screens and live design shares](0029-design-comments-and-shares.md) | 2026-10-21 | sign-in and team superseded by [share-with-any-email](share-with-any-email.md); who sees the reviewers by [mentions-in-share-comments](mentions-in-share-comments.md) |
| [0030. Transfers of a workspace to another machine and back](0030-transfers.md) | 2026-10-23 | accepted |
| [0031. Piloting a moved workspace from the Mac](0031-piloting-a-moved-workspace.md) | 2026-10-26 | accepted |
| [0032. Development data on a transfer](0032-development-data-on-a-transfer.md) | 2026-10-26 | accepted |
| [0033. GCP workers: creation, on-demand lifecycle, sign-in and remote editor](0033-gcp-workers.md) | 2026-10-26 | accepted |
| [0034. Shell commands in a chat (`!`)](0034-shell-commands-in-a-chat.md) | 2026-10-26 | accepted |
| [0035. Backups of a workspace running on a GCP worker](0035-worker-backups.md) | 2026-10-27 | accepted |
| [0036. Release automation](0036-release-automation.md) | 2026-10-28 | accepted |
| [0037. Local models through Ollama](0037-local-models.md) | 2026-10-29 | accepted |
| [0038. Sharing a workspace live, with suggestions](0038-workspace-shares.md) | 2026-10-29 | sign-in and team superseded by [share-with-any-email](share-with-any-email.md), sharing chosen chats allowed by [share-chosen-chats](share-chosen-chats.md) |
| [0039. Changing a chat's provider with confirmation](0039-changing-a-chats-provider.md) | 2026-10-29 | accepted |
| [0040. Render code review comments in chat](0040-code-comments.md) | 2026-10-29 | accepted |
| [0041. Archived search uses the archive date](0041-archive-search-order.md) | 2026-10-29 | superseded by [search-one-ranking](search-one-ranking.md) for searches; the archived list with nothing typed keeps this order |
| [0042. PostgreSQL inside Chauffeur](0042-postgresql-client.md) | 2026-10-29 | where connections are available superseded by [database-connections-for-every-workspace](database-connections-for-every-workspace.md), production write access superseded by [extension-pages](extension-pages.md) |
| [0043. Touch ID before non-SELECT SQL](0043-database-touch-id.md) | 2026-10-29 | accepted |
| [0044. Fall back to Codex for workspace titles](0044-title-provider-fallback.md) | 2026-10-29 | accepted |
| [0047. A chat started by `delegate` is a delegated chat](0047-delegated-chats.md) | 2026-10-29 | accepted |
| [0049. Transfer confirmation closes immediately](0049-background-transfer-confirmation.md) | 2026-10-29 | accepted |
| [0050. Release summaries through a Claude subscription](0050-release-summary-subscription.md) | 2026-10-29 | accepted |
| [0052. Prefill a new local workspace from a Slack message](0052-slack-new-workspace.md) | 2026-10-29 | superseded by [slack-direct-desktop](slack-direct-desktop.md) |
| [0045. Identify daily review workspaces with a badge](0045-daily-review-badge.md) | 2026-10-30 | accepted |
| [0046. Pull requests are checked on Linux, macOS is checked at release](0046-linux-checks-per-pull-request.md) | 2026-10-30 | accepted |
| [0048. One agent signed in on a worker is enough for a transfer](0048-one-agent-signed-in-on-a-worker.md) | 2026-10-30 | accepted |
| [0051. GitHub without Homebrew: Chauffeur's own `gh`, signed in in the browser](0051-github-without-homebrew.md) | 2026-10-30 | accepted |
| [0053. Create a design from Command N](0053-create-design-from-command-n.md) | 2026-10-30 | accepted |
| [ADRs are named by their slug, without a number](adrs-named-by-slug.md) | 2026-10-30 | accepted |
| [The credential vault and the relay-hosted controller are removed](credential-vault-removed.md) | 2026-10-31 | accepted |
| [A worker gets the Mac's GitHub and AWS SSO access on each send](worker-github-and-aws-access.md) | 2026-10-31 | accepted |
| [Archiving a workspace that runs on another machine brings it back first](archive-a-moved-workspace.md) | 2026-11-02 | accepted |
| [Design chats run on Codex too](codex-design-chats.md) | 2026-11-02 | accepted |
| [Open Slack context directly in the desktop](slack-direct-desktop.md) | 2026-11-02 | accepted |
| [A worker gets the Mac's Claude Code configuration on each send](worker-claude-code-configuration.md) | 2026-11-02 | accepted |
| [A worker installs the toolchains each repo declares](worker-toolchains.md) | 2026-11-02 | accepted |
| [A transfer updates a worker that runs another Chauffeur version](worker-updated-by-a-transfer.md) | 2026-11-02 | accepted |
| [Error toasts are reported to Sentry, as the user chooses](error-reports-to-sentry.md) | 2026-11-03 | accepted |
| [Chauffeur Core with official bundled extensions](official-bundled-extensions.md) | 2026-11-03 | accepted |
| [A guest deletes their suggestion and comments on a passage of an agent's message](share-guest-deletions-and-comments.md) | 2026-11-03 | accepted |
| [The share service's image is built off the relay's VM](share-image-built-off-the-vm.md) | 2026-11-03 | accepted |
| [A transfer carries the workspace folder's files outside its repos](transfer-carries-files-outside-the-repos.md) | 2026-11-03 | accepted |
| [The daemon follows git for a workspace's worktrees](worktrees-follow-git.md) | 2026-11-03 | accepted |
| [⌘Enter writes a design comment and sends it to the agent](comment-and-send-with-cmd-enter.md) | 2026-11-04 | accepted |
| [Official extensions download and update independently](independent-official-extension-updates.md) | 2026-11-04 | accepted |
| [Repos of every GitHub owner the account reaches, picked in a grouped picker](repos-of-every-github-owner.md) | 2026-11-04 | accepted |
| [Core and official extensions have separate source repositories](separate-extension-repositories.md) | 2026-11-04 | accepted |
| [Colleagues named on a share get an e-mail, sent through Amazon SES](share-invitation-emails.md) | 2026-11-04 | sender superseded by [share-invitation-sender](share-invitation-sender.md), recipients by [share-with-any-email](share-with-any-email.md) |
| [Core is published as open source, with no default pointing at Dialog's services](core-open-source-without-dialog-defaults.md) | 2026-11-05 | accepted; license resolved by [core-mit-license](core-mit-license.md) |
| [The macOS app can be signed with a Developer ID and notarized](developer-id-signing-and-notarization.md) | 2026-11-05 | accepted; the updater treating a signed app as an ad-hoc one superseded by [an-update-is-signed-by-the-same-team](an-update-is-signed-by-the-same-team.md) |
| [The new-workspace dialog puts the prompt first](new-workspace-prompt-first.md) | 2026-11-05 | accepted |
| [The iOS and Android companion has its own source repository](separate-mobile-repository.md) | 2026-11-05 | accepted |
| [Invitations come from the operator's sender, of a subdomain verified alone](share-invitation-sender.md) | 2026-11-05 | accepted |
| [Import from Conductor in one command](conductor-import.md) | 2026-11-06 | accepted |
| [File daily reviews in a folded section of their own](daily-reviews-in-their-own-section.md) | 2026-11-06 | accepted; the section in the sidebar superseded by [automations-page](automations-page.md) |
| [Interface mockup requests use Chauffeur design chats](design-requests-use-design-chats.md) | 2026-11-06 | accepted |
| [Create a design without repos](designs-without-repos.md) | 2026-11-06 | accepted |
| [Import public Claude Design canvases](import-public-claude-designs.md) | 2026-11-06 | accepted |
| [Features relying on a distribution's hosted services are for its members only](members-only-features.md) | 2026-11-06 | accepted; the phone is for everyone since [phone-for-everyone](phone-for-everyone.md) |
| [Rename a workspace from recent messages](rename-from-recent-messages.md) | 2026-11-06 | accepted |
| [Design and workspace shares on hosts of their own, one sign-in for both](share-hosts-per-kind.md) | 2026-11-06 | accepted |
| [Shares open to any e-mail address, with Google or a sign-in link](share-with-any-email.md) | 2026-11-06 | accepted |
| [Use Apple's system cryptography in the iOS companion](ios-system-cryptography.md) | 2026-11-07 | accepted |
| [Search every workspace on the machine, by keywords and by meaning](local-hybrid-search.md) | 2026-11-08 | accepted; how it is set up, and what ⌘K and the settings say of it, superseded by [search-by-meaning-in-one-click](search-by-meaning-in-one-click.md) |
| [Mentioning people in the comments of a shared design or workspace](mentions-in-share-comments.md) | 2026-11-08 | accepted |
| [Mobile appearance follows the system or an explicit preference](mobile-appearance.md) | 2026-11-08 | accepted |
| [Focused mobile navigation and separate preferences](mobile-focused-navigation.md) | 2026-11-08 | accepted; leaving out a global inbox and the management of GitHub superseded by [mobile-inbox-and-merging](mobile-inbox-and-merging.md) |
| [Review shared designs inside the mobile companion](mobile-hosted-review.md) | 2026-11-08 | accepted |
| [Mobile model selection and the Mac's workspace organization](mobile-models-and-workspace-hierarchy.md) | 2026-11-08 | accepted |
| [Open private Canvas screens on the phone](mobile-private-canvas.md) | 2026-11-08 | accepted |
| [Mobile dictation through Voxtral and the GCP relay](mobile-voxtral-dictation.md) | 2026-11-08 | accepted |
| [Routines: a prompt Chauffeur runs by itself at set times, born from a chat](routines.md) | 2026-11-08 | accepted; the sidebar section and the routine view superseded by [automations-page](automations-page.md) |
| [A workspace share holds all its chats or the ones its owner picks, and an import's prompt continues a single chat](share-chosen-chats.md) | 2026-11-08 | accepted |
| [A markdown file is commented on, shared alone, and its comments are sent to the chat that wrote it](comment-and-share-markdown-files.md) | 2026-11-09 | accepted |
| [Only Chauffeur Core is released under MIT](core-mit-license.md) | 2026-11-09 | accepted |
| [A delegated chat runs on its parent's agent, a review on the other](delegate-agent-and-model.md) | 2026-11-09 | accepted |
| [A delegated chat outlives its parent's turn, and its answer comes as a message](delegated-chats-outlive-the-parents-turn.md) | 2026-11-09 | accepted; an answer lost with the daemon superseded by [delegated-chats-close-once-answered](delegated-chats-close-once-answered.md) |
| [Find routines: proposing routines from the user's own recent requests](find-routines.md) | 2026-11-09 | accepted; the button and the suggestions in the sidebar superseded by [automations-page](automations-page.md) |
| [One design comment thread is sent to the agent alone](send-one-comment-thread.md) | 2026-11-09 | accepted |
| [HTML and PDF deliverables stay in their conversation](chat-document-deliverables.md) | 2026-11-10 | version history superseded by [deliverable-versions](deliverable-versions.md) |
| [Core CI checks the changed surface and packages Linux on a separate schedule](core-ci-by-changed-surface.md) | 2026-11-10 | accepted |
| [Core starts with a new GitHub repository and a single initial commit](core-fresh-public-history.md) | 2026-11-10 | accepted |
| [Independent extension releases share the Core download repository](independent-extension-releases-on-core.md) | 2026-11-10 | accepted |
| [Manage outgoing shares and keep archived designs shared](manage-outgoing-shares.md) | 2026-11-10 | accepted; standalone file shares on a workspace's archive superseded by [archived-files-stay-shared](archived-files-stay-shared.md) |
| [Separate Core and Dialog release artifacts](separate-core-and-dialog-releases.md) | 2026-11-11 | accepted |
| [A chat's images are saved to Downloads by the desktop shell](attachments-saved-to-downloads.md) | 2026-11-13 | accepted |
| [A shared markdown file can carry the files it links to, on the same link](share-linked-files.md) | 2026-11-13 | accepted |
| [Brands give decks and documents one look, shared by link](brands.md) | 2026-11-14 | accepted |
| [A child workspace's requests reach its parent, where the user or the parent's agent answers them](child-questions-reach-the-parent.md) | 2026-11-14 | accepted; where they show while the Tasks view is beside the parent's chat superseded by [tasks-replace-the-board-tab](tasks-replace-the-board-tab.md); what the parent's agent may answer narrowed by [agents-never-raise-their-rights](agents-never-raise-their-rights.md) |
| [Deliverables keep their versions](deliverable-versions.md) | 2026-11-14 | accepted |
| [Reviews has an overview, evidence and dated recommendation follow-up](reviews-interface.md) | 2026-11-14 | superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md) |
| [Reviews learn across days and follow their recommendations](reviews-learn-across-days.md) | 2026-11-14 | accepted; "one to three experiments" as what the screen shows, and "analysis only" (no code changes or agent delegation), superseded by [reviews-subjects-and-decisions](reviews-subjects-and-decisions.md) |
| [Slide decks are chat deliverables with a reader, presenting and text editing](slide-decks.md) | 2026-11-14 | accepted |
| [The phone creates a workspace on the Mac](mobile-workspace-creation.md) | 2026-11-15 | accepted |
| [Reviews starts a fix in a new workspace and records the decision](reviews-fix-with-an-agent.md) | 2026-11-15 | superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md) |
| [Review conversations are read from Reviews, not listed in the sidebar](reviews-without-sidebar-conversations.md) | 2026-11-15 | accepted; the Reviews entry in the sidebar superseded by [automations-page](automations-page.md) |
| [Chats read the Claude memory of their repo](claude-memory-per-repo.md) | 2026-11-16 | accepted; its limits on writing and on the first repo alone are superseded by [memory-in-the-agents-own-files](memory-in-the-agents-own-files.md) |
| [Reconnect MCP servers directly from their warning](direct-mcp-reconnection.md) | 2026-11-16 | accepted |
| [Reactivate an archived exploration](reactivate-archived-explorations.md) | 2026-11-16 | accepted |
| [Child workspaces have no count limit](unlimited-child-workspaces.md) | 2026-11-16 | accepted |
| [Telling the owner of comments that do not mention them, after a quiet half hour](untagged-comments-digest.md) | 2026-11-16 | accepted |
| [Make the interface foundations and recovery paths dependable](ux-audit-foundations.md) | 2026-11-16 | accepted; the empty Processes view's guidance superseded by [run-button-replaces-processes](run-button-replaces-processes.md) |
| [Import from Claude Code in one command](claude-code-import.md) | 2026-11-17 | accepted |
| [Workspaces read the clone's local Claude settings](clone-local-claude-settings.md) | 2026-11-17 | accepted |
| [Create a GitHub repository from the repo picker](create-a-repo-from-the-repo-picker.md) | 2026-11-17 | accepted |
| [A delegated chat closes once it has answered, unless the user took part in it](delegated-chats-close-once-answered.md) | 2026-11-17 | accepted; what keeps one open changed on 2026-12-27, below |
| [Update and restart in one step, at once or once no agent works](restart-when-idle.md) | 2026-11-17 | accepted |
| [Check for Updates… in the app menu brings the update card back](update-from-the-menu.md) | 2026-11-17 | accepted; showing the hidden sidebar superseded by [sidebar-rail](sidebar-rail.md) |
| [Agents recap the user's work from their Chauffeur activity](activity-for-recaps.md) | 2026-11-18 | accepted |
| [Database connections belong to Chauffeur, not to a workspace](database-connections-for-every-workspace.md) | 2026-11-18 | accepted |
| [A repo declares the logins its work needs; Chauffeur checks them and renews one on approval](declared-sessions.md) | 2026-11-18 | accepted; an unattended run goes without a missing login and asks outside its chat, superseded by [a-run-says-what-it-did](a-run-says-what-it-did.md) |
| [GitHub by default, a self-hosted GitLab when the installation is set to it](gitlab-as-the-forge.md) | 2026-11-18 | accepted |
| [Mistral Vibe is a third agent, driven through ACP, on the user's Mistral plan](mistral-vibe-third-agent.md) | 2026-11-18 | accepted |
| [A Mistral Vibe conversation coming back replaces the copy it left](vibe-sessions-replaced-on-return.md) | 2026-11-18 | accepted |
| [Add connectors from the composer](add-connectors-from-the-composer.md) | 2026-11-19 | superseded by [Connect a tool once for every agent](one-connection-per-tool.md) |
| [Load the selected Codex model before the first turn](codex-first-turn-model-catalog.md) | 2026-11-19 | accepted |
| [Pilot GitHub's merge queue on Core](core-merge-queue-pilot.md) | 2026-11-19 | accepted |
| [An exploration's agent reads the network, the same for every agent](exploration-reads-the-network.md) | 2026-11-19 | accepted |
| [A fork's clone reads its base and its PRs from the parent](fork-clones.md) | 2026-11-19 | proposed, awaiting Justin |
| [Invitation-only mobile access](mobile-beta-access.md) | 2026-11-19 | accepted; a second relay, open to everyone, added by [phone-for-everyone](phone-for-everyone.md) |
| [Questions on shared designs](questions-on-shared-designs.md) | 2026-11-19 | accepted |
| [Routines made by hand, from the sidebar's "Routines" section](routines-by-hand.md) | 2026-11-19 | proposed; the "+" in the sidebar superseded by [automations-page](automations-page.md) |
| [Create workspaces from a repository or group in the sidebar](sidebar-repository-shortcuts.md) | 2026-11-19 | accepted |
| [Auto uses native Smart Approve in Vibe workspace chats](vibe-smart-approve.md) | 2026-11-19 | accepted |
| [Open the browser directly for sessions with browser consent](browser-consent-for-session-renewal.md) | 2026-11-20 | accepted |
| [Shared HTML documents take passage comments](comments-on-shared-html.md) | 2026-11-20 | accepted |
| [File workspaces by their exact repository set](exact-repository-section-matches.md) | 2026-11-20 | accepted |
| [Codex Security audits in a workspace](codex-security-audits.md) | 2026-11-23 | accepted |
| [Follow a participant on a shared design canvas](follow-design-view.md) | 2026-11-23 | accepted |
| [The user's own prompts, inserted from the composer with ⇧Tab](saved-prompts.md) | 2026-11-23 | accepted |
| [An exploration's agent ensures a declared login through a tool, not the CLI](session-ensure-tool-in-explorations.md) | 2026-11-23 | accepted; whose commands a session runs, and where, corrected by [an-exploration-prepares-no-command](an-exploration-prepares-no-command.md) |
| [A design chat started from a chat runs on that chat's agent](design-from-a-chat-keeps-its-agent.md) | 2026-11-24 | accepted |
| [A history exploration opens its latest imported session](import-history-latest-session-open.md) | 2026-11-24 | accepted |
| [A message steering the turn can be taken back until the agent reads it](take-back-a-steering-message.md) | 2026-11-24 | accepted |
| [Esc gives the interrupted message back to the composer, and Esc twice empties it](esc-gives-back-the-message-and-double-esc-empties.md) | 2026-11-25 | accepted |
| [Codex is updated from Chauffeur, in Settings › Agents and beside the error it causes](update-codex-from-chauffeur.md) | 2026-11-26 | accepted |
| [A design share's link shows a preview of the design to anyone who has it](design-link-previews.md) | 2026-11-27 | accepted |
| [Memory and global instructions stay in the agents' own files](memory-in-the-agents-own-files.md) | 2026-11-27 | accepted |
| [Reviews are subjects to decide, each arriving with its fix prepared](reviews-subjects-and-decisions.md) | 2026-11-27 | Mac interface and answers in part superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md) |
| [Each workspace has a board its agent keeps: steps and a note](workspace-board.md) | 2026-11-28 | accepted; the Board tab and the count on the sidebar row superseded by [tasks-replace-the-board-tab](tasks-replace-the-board-tab.md) |
| [A Claude exploration's sandbox reaches macOS's trustd, so that `gh` verifies GitHub's certificate](exploration-sandbox-reaches-trustd.md) | 2026-11-30 | accepted |
| [Debug mode for 24 hours, and a scrubbed export of the logs](debug-mode-and-logs-export.md) | 2026-12-02 | accepted |
| [Keep a workspace's file shares when it is archived](archived-files-stay-shared.md) | 2026-12-03 | accepted |
| [Model rules for the first chat of a child workspace](child-workspace-model-rules.md) | 2026-12-04 | accepted |
| [A shared design's link can aim at one screen or one page](links-to-a-design-screen-or-page.md) | 2026-12-04 | accepted |
| [HTML documents take passage comments in the app's reader](comment-html-documents-in-the-app.md) | 2026-12-08 | accepted |
| [Routine GitHub pull request reads in Vibe](vibe-routine-github-reads.md) | 2026-12-08 | accepted |
| [⌘K ranks a search in one list](search-one-ranking.md) | 2026-12-09 | accepted |
| [Editing a routine's schedule and run notifications](routine-run-notifications.md) | 2026-12-11 | accepted; blocked runs always notify regardless of the routine's settings, once per missing login for runs waiting on it, by [a-run-says-what-it-did](a-run-says-what-it-did.md) |
| [One shared Chrome for every chat's browser, with a context per chat](shared-browser-for-agents.md) | 2026-12-11 | accepted; which tools ask, and what the browser opens, extended by [agents-browser-opens-the-web-only](agents-browser-opens-the-web-only.md) |
| [Automatically update the Codex CLI by default](automatic-codex-updates.md) | 2026-12-12 | accepted |
| [A memory guard frees idle agents and names who uses the memory](memory-guard.md) | 2026-12-12 | measurement and late connections superseded by [memory-guard-footprint-and-standing-warning](memory-guard-footprint-and-standing-warning.md) |
| [Excluding Chauffeur's folder from Spotlight: guided, never automatic](spotlight-exclusion-guided.md) | 2026-12-12 | accepted |
| [Mac notification banners and Dock badge](mac-notifications.md) | 2026-12-13 | accepted; what the Dock counts superseded by [inbox](inbox.md) |
| [The memory guard counts the physical footprint, and an app connecting later finds its warning](memory-guard-footprint-and-standing-warning.md) | 2026-12-13 | accepted |
| [Reinstall a Codex that no longer runs, beside the chat that could not start](reinstall-a-broken-codex.md) | 2026-12-13 | accepted |
| [Settings navigation and task-specific model defaults](settings-navigation-and-model-defaults.md) | 2026-12-13 | accepted; its navigation superseded by [settings-in-nine-pages](settings-in-nine-pages.md) |
| [Personal workspace colors in the sidebar](workspace-colors.md) | 2026-12-13 | accepted |
| [Linear Map: an official extension that shows Linear projects and their agents as trees](linear-map-extension.md) | 2026-12-16 | proposed (asked by Benjamin 2026-12-16; awaiting Justin); how the sidebar comes back superseded by [sidebar-rail](sidebar-rail.md) |
| [Core reads Linear's people, cycles and loose issues for the Linear Map's Bubbles mode](linear-map-people-and-cycles.md) | 2026-12-17 | proposed (asked by Benjamin 2026-12-17; awaiting Justin) |
| [A ticket remembers when Linear last changed it as its agents know it](linear-ticket-changes.md) | 2026-12-17 | proposed (asked by Benjamin 2026-12-17; awaiting Justin) |
| [A Mac banner says the last message, and Chauffeur says when macOS blocks it](banners-say-the-last-message.md) | 2026-12-23 | accepted |
| [A phone notification opens the conversation it is about](phone-notifications-open-their-conversation.md) | 2026-12-23 | accepted |
| [Ultracode is a switch of each Claude chat, off by default](ultracode-per-chat.md) | 2026-12-23 | accepted |
| [A workspace whose agent left a task running shows working](running-tasks-show-the-workspace-working.md) | 2026-12-24 | accepted |
| [Each agent compacts its chats its own way](agents-compact-their-own-way.md) | 2026-12-27 | accepted |
| [Automations: what Chauffeur does by itself, on a page of its own](automations-page.md) | 2026-12-27 | accepted |
| [An automation proposes a change; the pull request exists only after a yes](automations-propose.md) | 2026-12-27 | accepted |
| [Choose the sidebar section of a new workspace when creating it](choose-a-section-for-a-new-workspace.md) | 2026-12-27 | accepted |
| [Daily reviews are archived once the weekly review has read them](daily-reviews-archived-once-read.md) | 2026-12-27 | accepted |
| [The Inbox: what waits for the user, in one place](inbox.md) | 2026-12-27 | single weekly line superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md) |
| [The phone answers what waits, and merges a pull request that is ready](mobile-inbox-and-merging.md) | 2026-12-27 | accepted |
| [A repository renamed on GitHub is followed when its names are nobody else's here](renamed-repositories.md) | 2026-12-27 | accepted |
| [The models an automation falls back on](routine-fallback-models.md) | 2026-12-27 | accepted |
| ["Send now" moves the agent's work to the background instead of interrupting it](send-now-moves-the-work-to-the-background.md) | 2026-12-27 | accepted |
| [The phone keeps several Macs, one session at a time](several-macs-on-the-phone.md) | 2026-12-27 | accepted |
| [The sidebar folds to a rail, which keeps what needs the user](sidebar-rail.md) | 2026-12-27 | accepted |
| [A Tasks view that fills itself replaces the Board tab](tasks-replace-the-board-tab.md) | 2026-12-27 | accepted |
| [A run says what it did, and starts once the Mac is awake](a-run-says-what-it-did.md) | 2026-12-28 | accepted |
| [An extension has its page, asks the user's agent, and hands results to a chat](extension-pages.md) | 2026-12-28 | accepted |
| [After an update, an extension that can no longer run gives way to the one Chauffeur brings](extensions-after-a-chauffeur-update.md) | 2026-12-28 | accepted |
| [Files from the phone](files-from-the-phone.md) | 2026-12-28 | accepted |
| [The first launch takes three steps, and ends on a first answer](first-launch-in-three-steps.md) | 2026-12-28 | accepted; its last step and "Getting started" also offer dictation since [dictation-where-one-writes](dictation-where-one-writes.md) |
| [What an agent did not get goes with the next message, or on "Try again", never by itself](messages-an-agent-did-not-get.md) | 2026-12-28 | accepted |
| [A conversation opens at its end on the phone](mobile-conversation-tail.md) | 2026-12-28 | accepted |
| [Open the main chat on the phone](mobile-main-chat.md) | 2026-12-28 | accepted |
| [The phone is for everyone](phone-for-everyone.md) | 2026-12-28 | superseded in part by [shared-service-allowance](shared-service-allowance.md) |
| [Each weekly review proposal gets an answer in the Inbox](review-proposals-in-the-inbox.md) | 2026-12-28 | accepted |
| [A Run button takes the place of the Processes tab](run-button-replaces-processes.md) | 2026-12-28 | accepted; a setup that fails in a folder an agent opened for itself is told to that agent, not in the Inbox, by [an-agents-folder-is-its-own-to-set-up](an-agents-folder-is-its-own-to-set-up.md) |
| [Search by meaning is turned on in one click](search-by-meaning-in-one-click.md) | 2026-12-28 | accepted |
| [Settings in nine pages without tabs, what few people change folded](settings-in-nine-pages.md) | 2026-12-28 | accepted |
| [What is typed stays as typed](what-is-typed-stays-as-typed.md) | 2026-12-29 | accepted |
| [A page Chauffeur serves keeps its sandbox wherever it is opened, and opens its own folder only](a-page-keeps-its-sandbox-and-its-folder.md) | 2026-12-30 | accepted |
| [The agents' browser opens the web only, and giving a page local files always asks](agents-browser-opens-the-web-only.md) | 2026-12-30 | accepted |
| [An agent gives no chat more rights than its own has](agents-never-raise-their-rights.md) | 2026-12-30 | accepted; messages, the words of a routine and what goes out with the user's accounts held to the same rights by [agents-write-within-their-own-rights](agents-write-within-their-own-rights.md) |
| [An exploration prepares no command that runs outside its sandbox](an-exploration-prepares-no-command.md) | 2026-12-30 | accepted |
| [What is imported from someone else brings no instructions for the agent](an-imported-design-brings-no-instructions.md) | 2026-12-30 | accepted |
| [An update of the Mac app is installed only when the same team signed it](an-update-is-signed-by-the-same-team.md) | 2026-12-30 | accepted |
| [The phones' pairing page opens from the Chauffeur app only](pairing-page-opens-from-the-app.md) | 2026-12-30 | accepted |
| [Without a share service, sharing leaves no trace](sharing-hidden-without-a-service.md) | 2026-12-30 | superseded in part by [shared-service-allowance](shared-service-allowance.md) |
| [A question stays open through a restart, and its answer starts the agent again](a-question-outlives-its-agent.md) | 2026-12-31 | accepted; its form is Justin's to confirm |
| [A Slack sign-in comes back to the computer that asked for it](a-slack-sign-in-comes-back-to-its-computer.md) | 2026-12-31 | accepted |
| [What an agent asks of Chauffeur stays within its own rights, its messages included](agents-write-within-their-own-rights.md) | 2026-12-31 | accepted |
| [An agent's own folder is its own to set up](an-agents-folder-is-its-own-to-set-up.md) | 2026-12-31 | accepted |
| [A design chat looks at its screens in Chauffeur's browser, whatever the setting](design-chats-look-at-their-screens-in-chauffeurs-browser.md) | 2026-12-31 | accepted |
| [The memory of a repo is read by another agent when its own refuses to](memory-read-by-another-agent.md) | 2026-12-31 | accepted |
| [What a share holds, and what its guests read](what-a-share-holds-and-shows.md) | 2026-12-31 | accepted |
| [An agent is told once its work is released](agents-told-of-releases.md) | 2027-01-01 | accepted |
| [Dictation runs on this computer, with Parakeet](dictation-on-this-computer.md) | 2027-01-01 | accepted |
| [Show the words while the user is dictating](dictation-preview.md) | 2027-01-01 | accepted |
| [Dictation is offered where one writes, and from the first launch](dictation-where-one-writes.md) | 2027-01-01 | accepted |
| [Private reports and local control of shared links](share-moderation.md) | 2027-01-01 | accepted |
| [A shared service with a storage allowance for outside accounts](shared-service-allowance.md) | 2027-01-01 | accepted |
| [The phone is quiet while the Mac is used](the-phone-is-quiet-while-the-mac-is-used.md) | 2027-01-01 | accepted |
| [Connect a tool once for every agent](one-connection-per-tool.md) | 2027-01-02 | accepted, supersedes [Add connectors from the composer](add-connectors-from-the-composer.md) |
| [A publication appears in chat without waking the agent](release-publication-in-chat.md) | 2027-01-02 | accepted, complements [Agents told of releases](agents-told-of-releases.md) |
