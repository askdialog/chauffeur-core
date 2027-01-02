//! Public OAuth clients, registered for this particular loopback address.
//! No provider response text or reqwest error crosses the module boundary.
use super::{ConnectionLevel, Service};
use crate::google::{LeftOn, brought_back, redirect_params};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

pub(super) fn random() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}

#[derive(Deserialize)]
struct Resource {
    resource: String,
    authorization_servers: Vec<String>,
    scopes_supported: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Metadata {
    issuer: String,
    registration_endpoint: String,
    authorization_endpoint: String,
    token_endpoint: String,
    revocation_endpoint: Option<String>,
    code_challenge_methods_supported: Vec<String>,
    scopes_supported: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Registration {
    client_id: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Grant {
    pub level: ConnectionLevel,
    client_id: String,
    resource: String,
    token: String,
    revoke: Option<String>,
    refresh: String,
}

pub(super) struct Access {
    pub value: String,
    pub until: Instant,
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

pub(super) struct Login {
    pub url: String,
    listener: TcpListener,
    redirect: String,
    state: String,
    verifier: String,
    grant: Grant,
}

fn endpoint(address: &str) -> Option<Url> {
    let url = Url::parse(address).ok()?;
    let secure = url.scheme() == "https"
        || (cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"));
    (secure
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

async fn read<T: DeserializeOwned>(mut response: reqwest::Response) -> Option<T> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > 256 * 1024 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

async fn fetch<T: DeserializeOwned>(client: &Client, urls: &[String]) -> Option<T> {
    for url in urls {
        if let Ok(response) = client
            .get(endpoint(url)?)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            && response.status().is_success()
            && let Some(data) = read(response).await
        {
            return Some(data);
        }
    }
    None
}

async fn discover(
    client: &Client,
    service: &Service,
) -> Option<(Metadata, Resource, Option<String>)> {
    let url = endpoint(&service.url)?;
    let root = url.origin().ascii_serialization();
    let path = url.path();
    let mut urls = Vec::new();
    let mut scope = None;
    if let Ok(challenge) = client
        .get(url.clone())
        .header("accept", "text/event-stream")
        .timeout(Duration::from_secs(5))
        .send()
        .await
        && challenge.status() == reqwest::StatusCode::UNAUTHORIZED
        && let Some(value) = challenge
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok())
    {
        let parameters = value.strip_prefix("Bearer ").unwrap_or(value);
        for pair in parameters.split(',') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            let value = value.trim().trim_matches('"');
            if key.eq_ignore_ascii_case("scope") && !value.is_empty() {
                scope = Some(value.to_owned());
            }
            if key.eq_ignore_ascii_case("resource_metadata")
                && endpoint(value).is_some_and(|metadata| metadata.origin() == url.origin())
            {
                urls.push(value.to_owned());
            }
        }
    }
    urls.push(format!("{root}/.well-known/oauth-protected-resource{path}"));
    urls.push(format!("{root}/.well-known/oauth-protected-resource"));
    urls.dedup();
    let resource: Resource = fetch(client, &urls).await?;
    let target = endpoint(&resource.resource)?;
    if target.origin() != url.origin() || !(url == target || target.path() == "/") {
        return None;
    }
    let issuer = resource.authorization_servers.first()?;
    let auth = endpoint(issuer)?;
    let root = auth.origin().ascii_serialization();
    let path = auth.path().trim_end_matches('/');
    let mut urls = vec![
        format!("{root}/.well-known/oauth-authorization-server{path}"),
        format!("{root}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        urls.push(format!("{root}{path}/.well-known/openid-configuration"))
    }
    let server: Metadata = fetch(client, &urls).await?;
    if server.issuer.trim_end_matches('/') != issuer.trim_end_matches('/')
        || !server
            .code_challenge_methods_supported
            .iter()
            .any(|s| s == "S256")
    {
        return None;
    }
    Some((server, resource, scope))
}

fn requested_scope(
    level: ConnectionLevel,
    challenge: Option<String>,
    resource: Option<Vec<String>>,
    server: Option<Vec<String>>,
) -> Option<String> {
    // The authorization server can advertise administrative scopes unrelated to MCP.
    if level == ConnectionLevel::Read {
        for scopes in [&resource, &server].into_iter().flatten() {
            let reads: Vec<_> = scopes
                .iter()
                .filter(|s| *s == "read" || s.ends_with(":read"))
                .map(String::as_str)
                .collect();
            if !reads.is_empty() {
                return Some(reads.join(" "));
            }
        }
    }
    challenge.or_else(|| resource.filter(|s| !s.is_empty()).map(|s| s.join(" ")))
}

pub(super) async fn start(
    client: &Client,
    service: &Service,
    level: ConnectionLevel,
) -> Option<Login> {
    let (meta, resource, challenge) = discover(client, service).await?;
    let listener = TcpListener::bind("127.0.0.1:0").await.ok()?;
    let redirect = format!("http://{}/callback", listener.local_addr().ok()?);
    let registration = json!({
        "client_name": "Chauffeur",
        "redirect_uris": [redirect],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    });
    let response = client
        .post(endpoint(&meta.registration_endpoint)?)
        .json(&registration)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let registration: Registration = read(response).await?;
    let state = random();
    let verifier = random();
    let mut url = endpoint(&meta.authorization_endpoint)?;
    url.query_pairs_mut().extend_pairs([
        ("client_id", registration.client_id.as_str()),
        ("response_type", "code"),
        ("state", &state),
        ("redirect_uri", &redirect),
        ("code_challenge_method", "S256"),
        (
            "code_challenge",
            &B64.encode(Sha256::digest(verifier.as_bytes())),
        ),
        ("resource", &service.url),
    ]);
    if let Some(scope) = requested_scope(
        level,
        challenge,
        resource.scopes_supported,
        meta.scopes_supported,
    ) {
        url.query_pairs_mut().append_pair("scope", &scope);
    }
    Some(Login {
        url: url.into(),
        state,
        listener,
        redirect,
        verifier,
        grant: Grant {
            client_id: registration.client_id,
            resource: service.url.clone(),
            level,
            token: endpoint(&meta.token_endpoint)?.into(),
            revoke: meta.revocation_endpoint,
            refresh: String::new(),
        },
    })
}

impl Login {
    pub async fn finish(self, client: &Client) -> Option<(Grant, Access)> {
        let code = brought_back(&self.listener, |request| {
            if !request.starts_with("GET /callback?") {
                return None;
            }
            let (code, state, error) = redirect_params(request);
            if state.as_ref() != Some(&self.state) || (code.is_none() && error.is_none()) {
                return None;
            }
            let done = error.is_none();
            Some((
                if done { code } else { None },
                LeftOn {
                    done,
                    lang: "en",
                    title: if done {
                        "Return to Chauffeur"
                    } else {
                        "Sign-in cancelled"
                    },
                    text: "Close this tab and check the connection in Chauffeur.",
                },
            ))
        })
        .await
        .ok()??;
        self.grant
            .exchange(
                client,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("redirect_uri", &self.redirect),
                    ("code_verifier", &self.verifier),
                ],
            )
            .await
            .ok()
    }
}

pub(super) enum Failure {
    Expired,
    Temporary,
}

impl Grant {
    async fn exchange(
        &self,
        client: &Client,
        extra: &[(&str, &str)],
    ) -> Result<(Self, Access), Failure> {
        use Failure::*;
        let mut fields = vec![
            ("client_id", self.client_id.as_str()),
            ("resource", self.resource.as_str()),
        ];
        fields.extend_from_slice(extra);
        let response = client
            .post(endpoint(&self.token).ok_or(Expired)?)
            .form(&fields)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|_| Temporary)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body = read::<serde_json::Value>(response)
                .await
                .unwrap_or_default();
            return Err(
                if matches!(status, 400 | 401 | 403)
                    && !matches!(
                        body["error"].as_str(),
                        Some("temporarily_unavailable" | "server_error")
                    )
                {
                    Expired
                } else {
                    Temporary
                },
            );
        }
        let tokens: Tokens = read(response).await.ok_or(Temporary)?;
        let mut grant = self.clone();
        if let Some(refresh) = tokens.refresh_token {
            grant.refresh = refresh
        }
        if grant.refresh.is_empty() || tokens.access_token.is_empty() {
            return Err(Expired);
        }
        let ttl = tokens.expires_in.unwrap_or(3600).min(86400);
        Ok((
            grant,
            Access {
                value: tokens.access_token,
                until: Instant::now() + Duration::from_secs(ttl - (ttl / 10).min(60)),
            },
        ))
    }

    pub async fn refresh(&self, client: &Client) -> Result<(Self, Access), Failure> {
        self.exchange(
            client,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &self.refresh),
            ],
        )
        .await
    }

    pub async fn revoke(&self, client: &Client) {
        if let Some(url) = self.revoke.as_deref().and_then(endpoint) {
            let _ = client
                .post(url)
                .timeout(Duration::from_secs(5))
                .form(&[
                    ("client_id", self.client_id.as_str()),
                    ("token", &self.refresh),
                    ("token_type_hint", "refresh_token"),
                ])
                .send()
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_scopes_prefer_the_resource_then_server_then_write_fallback() {
        let select = |level, resource: &str, server: &str| {
            requested_scope(
                level,
                Some("basic".into()),
                Some(vec![resource.into()]),
                Some(vec![server.into()]),
            )
            .unwrap()
        };
        assert_eq!(
            select(ConnectionLevel::Read, "issues:read", "read"),
            "issues:read"
        );
        assert_eq!(select(ConnectionLevel::Read, "write", "read"), "read");
        assert_eq!(select(ConnectionLevel::Read, "write", "admin"), "basic");
        assert_eq!(select(ConnectionLevel::Write, "write", "admin"), "basic");
        assert_eq!(
            requested_scope(
                ConnectionLevel::Write,
                None,
                Some(vec!["write".into()]),
                Some(vec!["admin".into()])
            )
            .unwrap(),
            "write"
        );
    }
}
