# An agent is told once its work is released

- **Date:** 2027-01-01
- **Status:** accepted

## Context

Chauffeur tells an agent that its pull request was merged (story 33). What comes next is often a release: someone publishes it on GitHub, and its workflow deploys it, for some ten minutes. The user went back to each chat to say that it was published, and the agent then asked GitHub again and again until the deployment had ended. Asked by Justin on 2027-01-01: tell it as a merge is told, in every repo, except to the agent that published the release itself.

## Decision

- **A chat is told that a release which holds a pull request of its workspace is out**, in one message whatever the number of its pull requests, and so is its parent workspace's chat, as for a merge.
- **It is told once what the release started has ended, well or not**, rather than when it is published: before, the agent would look at a production that does not have its work yet.
- **The agent that published the release is not told**: one of its commands was publishing it then. In doubt it is told, as for a merge.

## Consequences

Chosen while building:

- The release is the one GitHub shows as the repo's latest: neither a draft nor a prerelease. Nor that of a tool the repo also ships, which would hold every change merged before it, as long as it is published without being the latest (`gh release create --latest=false`).
- What it started is the runs of workflows that GitHub ties to its tag, for the release or for the push of the tag. Skipped ones count for nothing. When none is there after two minutes, it is told as published. What GitHub does not say is not taken for an end: it is asked again, and told as published after three hours.
- A release holds a pull request when GitHub finds its merge commit among the tag's. A change that was cherry-picked is not seen: it is told with the next release that holds the original.
- Followed are the pull requests whose merge Chauffeur saw, whoever made it, for 30 days. Each workspace keeps what it waits for, its own and its children's, so that a parent is told though its child was archived since, and a restart loses nothing.
- The release that holds a pull request is followed to its end, though another becomes the latest meanwhile.
- A failure is told once for a release, and the agent is asked to look whether its changes are the cause, to run nothing again and to publish nothing without the user's word. Its pull requests are followed on: the same release, started again, or the next one, is told once it ends well.
- The message says what GitHub says, that the workflows ended well, not that production works.
- Agents are told not to wait in a loop for someone else to merge or to publish: they end their turn. In December, 21 chats of one machine had such loops. They are told too that what they merge or publish themselves is theirs to follow.
- Releases are looked at while the app shows, every two minutes at most: a query for twenty repos, and another when one has a new release. Once one that holds a pull request is under way, they are looked at each minute, for three hours at most, the app hidden or not.
- A pull request now wakes its agent twice, when it is merged and when it is released.

Not done: GitLab's releases; prereleases; a deployment that the release's own workflows do not wait for; a workspace moved to a worker between the merge and the release, which the worker does not follow.
