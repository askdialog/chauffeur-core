//! Reader reports and access changes. Operator commands write to SQLite on this host.
use crate::{
    Identity, Reject, Service, internal,
    mail::{self, Email},
    now_ms,
};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Default, clap::Args)]
pub struct Policies {
    /// Combined storage of non-member accounts in MiB. Unset means no shared limit.
    #[arg(long, env = "SHARE_OUTSIDE_STORAGE_MB", value_parser = clap::value_parser!(u64).range(1..=999_999_999_999))]
    pub outside_storage_mb: Option<u64>,
    /// Lower the rolling 24-hour invitation limit for each non-member.
    #[arg(long, env = "SHARE_OUTSIDE_INVITATIONS_PER_DAY", value_parser = clap::value_parser!(u32).range(0..=50))]
    pub outside_invitations_per_day: Option<u32>,
    /// Where private reports go. Enables Report on open shares.
    #[arg(long, env = "SHARE_CONTACT")]
    pub contact: Option<String>,
    #[arg(long, env = "SHARE_TERMS_URL")]
    pub terms_url: Option<String>,
    #[arg(long, env = "SHARE_PRIVACY_URL")]
    pub privacy_url: Option<String>,
}

impl Policies {
    pub fn validate(&mut self) -> anyhow::Result<()> {
        for setting in [
            &mut self.contact,
            &mut self.terms_url,
            &mut self.privacy_url,
        ] {
            *setting = setting
                .take()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        if let Some(email) = &self.contact {
            anyhow::ensure!(mail::is_address(email), "--contact needs one email address");
        }
        for link in [&self.terms_url, &self.privacy_url].into_iter().flatten() {
            anyhow::ensure!(
                url::Url::parse(link)?.scheme() == "https",
                "Use HTTPS for terms and privacy"
            );
        }
        Ok(())
    }
}

/// Only pages of the signed-out account need a check. Operator changes and lagged
/// receivers recheck everything, including desktop connections.
pub(crate) async fn changed(
    access: &mut tokio::sync::broadcast::Receiver<Option<String>>,
    reader: Option<&str>,
) {
    while let Ok(Some(email)) = access.recv().await {
        if reader == Some(email.as_str()) {
            break;
        }
    }
}

impl Service {
    pub(crate) fn account_generation(&self, email: &str) -> Result<u64, Reject> {
        let (generation, blocked) = self.store.account(email).map_err(internal)?;
        if blocked {
            return Err(Reject(
                StatusCode::FORBIDDEN,
                self.with_contact("This account is blocked"),
            ));
        }
        Ok(generation)
    }

    pub(crate) fn current(&self, identity: &Identity) -> Result<(), Reject> {
        if self.account_generation(&identity.email)? != identity.generation
            || self
                .store
                .revoked(identity.session.as_deref())
                .map_err(internal)?
        {
            return Err(Reject(
                StatusCode::UNAUTHORIZED,
                "Sign in again to open this share".into(),
            ));
        }
        Ok(())
    }

    fn with_contact(&self, reason: &str) -> String {
        match &self.policies.contact {
            Some(email) => format!("{reason} — contact {email}."),
            None => format!("{reason} — contact the share service operator."),
        }
    }

    pub(crate) fn stopped_reason(&self, id: &str) -> String {
        if self.store.removed(id).unwrap_or(false) {
            self.with_contact("share_stopped: The service stopped this share")
        } else {
            "This share was stopped".into()
        }
    }

    // Only the operator's separate SQLite connection changes data_version. One check serves
    // all sockets. Sign-out, written on this connection, wakes readers directly.
    pub(crate) fn watch_access(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let mut next_cleanup = 0;
        let mut version = self.store.data_version().ok();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                let Some(service) = weak.upgrade() else { break };
                if now_ms() >= next_cleanup {
                    if let Err(error) = service.store.prune_reports(now_ms()) {
                        tracing::warn!(%error,"report cleanup failed")
                    }
                    next_cleanup = now_ms() + 3600000;
                }
                let next = service.store.data_version().ok();
                if next != version || next.is_none() {
                    version = next;
                    let _ = service.access.send(None);
                }
            }
        });
    }
}

#[derive(Deserialize)]
pub(crate) struct Report {
    reason: String,
    #[serde(default)]
    note: String,
}

pub(crate) async fn report(
    State(service): State<Arc<Service>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Report>,
) -> Result<StatusCode, Reject> {
    let Some(to) = &service.policies.contact else {
        return Err(Reject(
            StatusCode::NOT_FOUND,
            "Reporting is unavailable".into(),
        ));
    };
    service.same_site(&headers)?;
    let me = service.reviewer_identity(&headers)?;
    match kind.as_str() {
        "shares" => {
            service.viewable(&id, &me)?;
        }
        "workspace-shares" => {
            service.workspace_viewable(&id, &me)?;
        }
        _ => {
            return Err(Reject(
                StatusCode::NOT_FOUND,
                "There is no such share".into(),
            ));
        }
    }
    if !matches!(body.reason.as_str(), "spam" | "abuse" | "privacy" | "other")
        || body.note.chars().count() > 1000
    {
        return Err(Reject(
            StatusCode::BAD_REQUEST,
            "Choose a reason and enter up to 1,000 characters.".into(),
        ));
    }
    let number = service
        .store
        .report(&id, &me.email, &body.reason, body.note.trim(), now_ms())
        .map_err(internal)?
        .ok_or_else(|| {
            Reject(
                StatusCode::TOO_MANY_REQUESTS,
                "You can send five reports in 24 hours. Try again later.".into(),
            )
        })?;
    if !service
        .store
        .notify_report(&id, now_ms())
        .map_err(internal)?
    {
        return Ok(StatusCode::NO_CONTENT);
    }
    // The operator reads personal details on the machine, outside the mail system.
    let text = format!(
        "Report {number} about share {id} ({}). Run chauffeur-design-share reports on the server to read it.",
        body.reason
    );
    service.config.mailer.send(vec![Email {
        to: to.clone(),
        reply_to: None,
        subject: format!("Share report {number}"),
        html: format!("<p>{}</p>", mail::escape(&text)),
        text,
    }]);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_contact_is_one_address_and_policies_use_https() {
        let mut settings = Policies {
            contact: Some("  ".into()),
            terms_url: Some("https://example.org/terms".into()),
            privacy_url: None,
            ..Default::default()
        };
        settings.validate().unwrap();
        assert!(settings.contact.is_none());
        settings.contact = Some("one@example.org,two@example.org".into());
        assert!(settings.validate().is_err());
        settings.contact = Some("one@example.org".into());
        settings.privacy_url = Some("http://example.org".into());
        assert!(settings.validate().is_err());
    }
}
