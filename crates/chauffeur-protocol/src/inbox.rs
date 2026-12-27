//! What the user put off in the Inbox (docs/adr/inbox.md). The clients work out what waits for
//! the user from the workspaces, routines, reviews and mentions they already hold; the daemon
//! keeps only what was put off, so that the Mac and the phone show the same list.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// An item put off until a moment.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct InboxLater {
    /// The item, as the clients name it (`request:<chat>`, `finished:<workspace>`…): opaque here.
    pub key: String,
    /// RFC 3339: the item's last event when it was put off. A later one brings it back at once.
    pub at: Option<String>,
    /// RFC 3339: when it comes back.
    pub until: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct InboxSetLaterParams {
    pub key: String,
    #[serde(default)]
    pub at: Option<String>,
    /// None brings the item back now.
    #[serde(default)]
    pub until: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxLaterResult {
    /// Those still to come back.
    pub later: Vec<InboxLater>,
}
