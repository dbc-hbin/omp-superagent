use std::time::Duration;
use std::sync::Arc;

use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use tokio::{
    sync::Mutex,
    time::{self, Instant},
};
use tokio_util::task::TaskTracker;
use crate::release::{Target, version};

use super::{
    Effect, State,
    model::{Interaction, snowflake},
    rest::Rest,
};

mod publication;
mod selection;
use publication::{NoticeDelivery, Publications};
use selection::interaction_deadline;

const INSTALLED: &str = env!("OMP_SUPERAGENT_VERSION");
const GITHUB_API: &str = "https://api.github.com/repos/dbc-hbin/omp-superagent/releases/latest";
const RELEASES: &str = "https://github.com/dbc-hbin/omp-superagent/releases";
const RUNBOOK: &str = "https://github.com/dbc-hbin/omp-superagent/blob/main/docs/OPERATIONS.en.md#update-an-existing-installation";
const BODY_LIMIT: usize = 256 * 1024;
const POLL_INTERVAL: Duration = Duration::from_secs(15 * 60);
const CHECK_INTERVAL: Duration = Duration::from_secs(30);
const UPDATE: &str = "install";
pub(super) const PREFIX: &str = "omp-sa-release:";

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    digest: Option<String>,
}

impl GitHubRelease {
    fn verified(self, installed: &str) -> anyhow::Result<Option<Target>> {
        use anyhow::{Context as _, ensure};

        let tag = self.tag_name.strip_prefix('v').context("GitHub did not return a canonical release tag")?;
        let candidate = version(tag).context("GitHub did not return a canonical release tag")?;
        let current = version(installed).context("Installed version is not canonical")?;
        ensure!(!self.draft && !self.prerelease, "GitHub did not return a published stable release");
        if candidate <= current {
            return Ok(None);
        }
        let filename = format!("omp-superagent-{tag}.tgz");
        let mut assets = self.assets.iter().filter(|asset| asset.name == filename);
        let asset = assets.next().context("GitHub did not return the packaged release")?;
        ensure!(assets.next().is_none() && asset.state == "uploaded", "GitHub package is not a unique uploaded asset");
        let digest = asset.digest.as_deref().and_then(|digest| digest.strip_prefix("sha256:"))
            .context("GitHub package did not include its SHA-256")?;
        let target = Target { version: tag.to_owned(), sha256: digest.to_owned() };
        ensure!(target.is_newer(installed), "GitHub package SHA-256 is not canonical");
        Ok(Some(target))
    }
}

async fn fetch(http: &Client, endpoint: &str) -> anyhow::Result<Option<Target>> {
    let mut response = http.get(endpoint)
        .header("accept", "application/vnd.github+json")
        .header("x-github-api-version", "2022-11-28")
        .send().await?;
    anyhow::ensure!(response.status().is_success(), "GitHub release lookup failed");
    anyhow::ensure!(response.content_length().is_none_or(|length| length <= BODY_LIMIT as u64), "GitHub release response is too large");
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(chunk.len() <= BODY_LIMIT - body.len(), "GitHub release response is too large");
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<GitHubRelease>(&body)?.verified(INSTALLED)
}

// One probe at a time for both the idle poller and explicit /update requests.
// Cache even failures briefly; owner clicks cannot amplify a provider outage.
type Check = Result<Option<Target>, ()>;

pub(super) struct ReleaseUpdates {
    http: Client,
    endpoint: Option<&'static str>,
    cache: Mutex<Option<(Instant, Check)>>,
    publications: Publications,
    dm_open: Arc<Mutex<i64>>,
    card_post: Arc<Mutex<i64>>,
    pub(super) posts: TaskTracker,
}

impl ReleaseUpdates {
    pub(super) fn new() -> anyhow::Result<Self> {
        Ok(Self {
            http: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .connect_timeout(Duration::from_secs(3))
                .timeout(Duration::from_secs(8))
                .user_agent(concat!("omp-superagent/", env!("OMP_SUPERAGENT_VERSION")))
                .build()?,
            endpoint: (!cfg!(test)).then_some(GITHUB_API),
            cache: Mutex::new(None),
            publications: Publications::default(),
            dm_open: Arc::new(Mutex::new(0)),
            card_post: Arc::new(Mutex::new(0)),
            posts: TaskTracker::new(),
        })
    }

    pub(super) fn has_source(&self) -> bool {
        self.endpoint.is_some()
    }

    #[cfg(test)]
    pub(super) async fn cache_target(&self, target: Target) {
        *self.cache.lock().await = Some((Instant::now(), Ok(Some(target))));
    }

    async fn check(&self) -> Check {
        let mut cache = self.cache.lock().await;
        if let Some((checked, result)) = cache.as_ref()
            && checked.elapsed() < CHECK_INTERVAL
        {
            return result.clone();
        }
        let result = fetch(&self.http, self.endpoint.ok_or(())?).await.map_err(|_| ());
        *cache = Some((Instant::now(), result.clone()));
        result
    }
}

fn release_notice(release: &Target, offer: bool) -> String {
    let version = &release.version;
    let update = if offer {
        "Use the menu below to request an update when Superagent is idle."
    } else {
        "To enable the update menu, set `discord.releaseUpdates` locally and restart the Gateway."
    };
    format!("Superagent v{version} is available (installed: v{INSTALLED}).\n[Official release]({RELEASES}/tag/v{version})\n{update} To update from the host, follow the [local update runbook]({RUNBOOK}).")
}

impl State {
    pub(super) async fn poll_releases(self: &Arc<Self>) {
        if self.ctx.ready().await.is_err() {
            return;
        }
        loop {
            let delay = match self.releases.check().await {
                Ok(Some(release)) => match self.notify_release(release).await {
                    Ok(delay) => delay,
                    Err(error) => {
                        eprintln!("Discord release notification could not be confirmed");
                        error.retry_after_ms.map(Duration::from_millis)
                    }
                },
                Ok(None) => None,
                Err(()) => {
                    eprintln!("Official Superagent release check could not be verified");
                    None
                }
            };
            time::sleep(delay.unwrap_or(POLL_INTERVAL).clamp(Duration::from_secs(1), POLL_INTERVAL)).await;
        }
    }

    pub(super) async fn release_check_command(self: &Arc<Self>, interaction: &Interaction, ready: bool, fresh: bool) -> Effect<()> {
        if !(fresh && interaction_deadline(interaction).is_some() && Rest::valid_receipt(interaction)) {
            return Ok(());
        }
        let Some(channel_id) = interaction.channel_id().filter(|id| snowflake(id)) else { return Ok(()) };
        if !ready || interaction.guild_id.is_some() {
            return self.rest.ephemeral(interaction, "Use /update in your one-to-one DM with Superagent when it is ready.").await;
        }
        let route = time::timeout(Duration::from_secs(1), self.channel_by_id(channel_id, false)).await
            .ok().and_then(Result::ok).and_then(|channel| self.release_dm(&channel));
        let Some(route) = route else {
            return self.rest.ephemeral(interaction, "Superagent could not verify this one-to-one DM.").await;
        };
        self.rest.callback(interaction, json!({"type":5,"data":{"flags":64}})).await?;
        let text = match self.releases.check().await {
            Ok(Some(release)) if self.config.release_updates => {
                let attempt = format!("discord:release:manual:{}", interaction.id);
                let version = release.version.clone();
                let rate_limited = || "Discord rate-limited the update card; nothing was posted. Wait before trying /update again, or use the local update runbook.".to_owned();
                match self.send_release_notice(release, route, attempt).await {
                    Ok(NoticeDelivery::Posted) => format!("Superagent v{version} is available. Use the new update card in this DM; nothing was installed."),
                    Ok(NoticeDelivery::Deferred(_)) => rate_limited(),
                    Err(error) if error.retry_after_ms.is_some() => rate_limited(),
                    _ => "Delivery of the update card could not be confirmed. No card will be automatically resent. Use the local update runbook if the card is unavailable.".to_owned(),
                }
            }
            Ok(Some(release)) => release_notice(&release, false),
            Ok(None) => format!("No newer official stable Superagent release found (installed: v{INSTALLED})."),
            Err(()) => "Superagent could not verify the latest official GitHub release. Try /update again later.".to_owned(),
        };
        self.rest.finish_ephemeral(interaction, &text).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, body::Body, extract::Request, http::StatusCode, response::IntoResponse};
    use serde_json::Value;
    use tokio::net::TcpListener;

    fn published(tag: &str) -> Value {
        json!({
            "tag_name": tag, "draft": false, "prerelease": false,
            "assets": [{"name": format!("omp-superagent-{}.tgz", tag.trim_start_matches('v')),
                "state": "uploaded", "digest": format!("sha256:{}", "ab".repeat(32))}],
        })
    }

    #[test]
    fn discord_release_requires_a_newer_canonical_tag_and_the_uploaded_package_digest() {
        let installed = "1.2.0";
        let verify = |response| serde_json::from_value::<GitHubRelease>(response).unwrap().verified(installed);
        let valid = published("v1.10.1");
        let candidate = verify(valid.clone()).unwrap().unwrap();
        assert_eq!(candidate.version, "1.10.1");
        assert_eq!(candidate.sha256, "ab".repeat(32));
        for tag in ["v1.2.0", "v1.1.99", "v0.99.1"] {
            assert_eq!(verify(published(tag)).unwrap(), None);
        }
        for tag in ["1.10.1", "V1.10.1", "vv1.10.1", "v01.10.1", "v1.10.01", "v1.10.1-beta", "v1.10.1+build", "v4294967296.0.0", "v1.10.1.0"] {
            assert!(verify(published(tag)).is_err(), "{tag}");
        }
        for (path, invalid) in [
            ("/draft", json!(true)),
            ("/prerelease", json!(true)),
            ("/assets/0/name", json!("omp-superagent-1.10.1.tar.gz")),
            ("/assets/0/state", json!("new")),
            ("/assets/0/digest", Value::Null),
            ("/assets/0/digest", json!(format!("sha256:{}", "AB".repeat(32)))),
            ("/assets/0/digest", json!(format!("sha512:{}", "ab".repeat(32)))),
            ("/assets/0/digest", json!(format!("sha256:{}", "ab".repeat(31)))),
        ] {
            let mut response = valid.clone();
            *response.pointer_mut(path).unwrap() = invalid;
            assert!(verify(response).is_err(), "{path}");
        }
        let mut duplicate = valid.clone();
        duplicate["assets"].as_array_mut().unwrap().push(valid["assets"][0].clone());
        assert!(verify(duplicate).is_err());
    }

    #[tokio::test]
    async fn discord_release_http_probe_is_credentialless_and_rejects_redirects_and_oversized_streams() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().fallback(|request: Request| async move {
            assert!(request.headers().get("authorization").is_none());
            assert!(request.headers().get("cookie").is_none());
            assert_eq!(request.headers()["accept"], "application/vnd.github+json");
            match request.uri().path() {
                "/latest" => Json(published("v4294967295.1.2")).into_response(),
                "/redirect" => (StatusCode::FOUND, [("location", "/latest")]).into_response(),
                "/too-large" => Body::from_stream(futures_util::stream::iter([
                    Ok::<_, std::io::Error>(vec![b' '; BODY_LIMIT]),
                    Ok(vec![b' '; 1]),
                ])).into_response(),
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let release = ReleaseUpdates::new().unwrap();
        assert_eq!(fetch(&release.http, &format!("{url}/latest")).await.unwrap().unwrap().version, "4294967295.1.2");
        assert!(fetch(&release.http, &format!("{url}/redirect")).await.unwrap_err().to_string().contains("lookup failed"));
        assert!(fetch(&release.http, &format!("{url}/too-large")).await.unwrap_err().to_string().contains("too large"));
        server.abort();
    }
}
