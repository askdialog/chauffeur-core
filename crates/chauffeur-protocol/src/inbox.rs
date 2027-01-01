//! What the user put off in the Inbox, or asked to be reminded of (docs/adr/inbox.md). The clients
//! work out what waits for the user from the workspaces, routines, reviews and mentions they already
//! hold; the daemon keeps only until when, so that the Mac and the phone show the same list, says
//! when the moment comes, and keeps where the user was told of it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Where the user is told of what comes back.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum InboxScreen {
    /// This computer, by the app.
    Desktop,
    /// The user's phones, by their host.
    Phone,
}

/// An item put off until a moment, or a conversation to be reminded of then.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct InboxLater {
    /// The item, as the clients name it (`request:<chat>`, `finished:<workspace>`…), or what the
    /// user asked to be reminded of (`reminder:<workspace>`, `reminder:<workspace>:<chat>`): opaque
    /// here.
    pub key: String,
    /// RFC 3339: the item's last event when it was put off. A later one brings it back at once.
    pub at: Option<String>,
    /// RFC 3339: when it comes back.
    pub until: String,
    /// Names this request: the same item put off again has another.
    #[serde(default)]
    #[ts(as = "Option<String>", optional)]
    pub id: String,
    /// RFC 3339: when its moment came, as the daemon saw it. Kept a month from then, for the item to
    /// say it is a reminder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub came_at: Option<String>,
    /// Once it came, where the user is still to be told of it (`inbox.told`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<InboxScreen>>", optional)]
    pub to_tell: Vec<InboxScreen>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct InboxSetLaterParams {
    pub key: String,
    #[serde(default)]
    pub at: Option<String>,
    /// None brings the item back now, or drops the reminder. A moment already past comes at once.
    #[serde(default)]
    pub until: Option<String>,
    /// For one that had come, put back as it was by an undo: where the user is still to be told of it.
    #[serde(default)]
    pub to_tell: Option<Vec<InboxScreen>>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxLaterResult {
    /// Those still to come back, and those that did lately, in the order they were asked for.
    pub later: Vec<InboxLater>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxToldParams {
    /// The request's (`InboxLater::id`).
    pub id: String,
    pub on: InboxScreen,
    /// For an individual phone, before the host marks a reminder told on the whole screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_id: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxToldResult {
    /// False when the user was told there already, or when it is no longer kept.
    pub first: bool,
}

/// A delivery for the mobile host only. It never marks or moves a row in the Inbox.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxPhone {
    /// A fresh id for a live request, or the reminder's id when it came back.
    pub id: String,
    pub reminder: bool,
    pub key: String,
    /// A different request in the same conversation must not revive this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
    /// Phone identities scoped to their relay, or device ids for older receipts. The host checks their current grants again before sending.
    pub to_tell: Vec<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default)]
#[ts(export)]
pub struct InboxPhoneParams {
    /// Absent to read all live requests. With one, keep its original recipients and return only it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub put: Option<InboxPhone>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct InboxPhoneResult {
    pub pending: Vec<InboxPhone>,
}
