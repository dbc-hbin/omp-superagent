use anyhow::{Result, ensure};
use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::{Store, get_meta, set_meta};

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct PeerRequest {
    pub scope: String,
    pub bot: String,
    pub allow: bool,
}

#[derive(Deserialize, Serialize)]
struct Grant {
    request: u64,
    since: Option<u64>,
}

pub(crate) enum Decision {
    Allowed,
    Removed,
    Cancelled,
    Stale,
}

pub(crate) struct DiscordPeers<'a>(pub &'a Store);

pub(crate) fn allowed_at(db: &Connection, scope: &str, bot: &str, created_at: u64) -> Result<bool> {
    let grant = get_meta(db, &format!("discord:peer:{scope}:{bot}"))?
        .map(|saved| serde_json::from_str::<Grant>(&saved))
        .transpose()?;
    Ok(grant.and_then(|grant| grant.since).is_some_and(|since| created_at > since))
}

impl DiscordPeers<'_> {
    pub(crate) fn allowed(&self, scope: &str, bot: &str, created_at: u64) -> Result<bool> {
        let db = self.0.db()?;
        allowed_at(&db, scope, bot, created_at)
    }

    pub(crate) fn open(&self, id: u64, request: &PeerRequest) -> Result<()> {
        let key = format!("discord:peer-request:{id}");
        let saved = serde_json::to_string(request)?;
        self.0.insert_meta_if_absent([(key, saved.as_str())])
    }

    pub(crate) fn request(&self, id: u64) -> Result<Option<PeerRequest>> {
        Ok(self.0.get_meta(&format!("discord:peer-request:{id}"))?
            .map(|saved| serde_json::from_str(&saved)).transpose()?)
    }

    pub(crate) fn decide(&self, id: u64, request: &PeerRequest, confirmed_at: Option<u64>) -> Result<Decision> {
        let mut db = self.0.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let decision = format!("discord:peer-decision:{id}");
        if get_meta(&tx, &decision)?.is_some() {
            return Ok(Decision::Stale);
        }
        let saved = get_meta(&tx, &format!("discord:peer-request:{id}"))?;
        ensure!(saved.as_deref() == Some(serde_json::to_string(request)?.as_str()), "Discord peer request changed");
        let result = if let Some(at) = confirmed_at {
            let key = format!("discord:peer:{}:{}", request.scope, request.bot);
            let prior = get_meta(&tx, &key)?
                .map(|saved| serde_json::from_str::<Grant>(&saved)).transpose()?;
            if prior.as_ref().is_some_and(|previous| previous.request >= id) {
                return Ok(Decision::Stale);
            }
            let since = request.allow.then(|| prior.and_then(|previous| previous.since).unwrap_or(at));
            set_meta(&tx, &key, &serde_json::to_string(&Grant { request: id, since })?)?;
            if request.allow { Decision::Allowed } else { Decision::Removed }
        } else {
            Decision::Cancelled
        };
        set_meta(&tx, &decision, "true")?;
        tx.commit()?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn discord_peer_grants_survive_reopen_and_stale_cards_cannot_restore_access() -> Result<()> {
        let root = tempfile::tempdir()?;
        let request = |scope: &str, allow| PeerRequest { scope: scope.to_owned(), bot: "81".into(), allow };
        {
            let store = Store::open(root.path())?;
            let peers = DiscordPeers(&store);
            let allow = request("71:42:77:88", true);
            let sibling = request("71:42:77:90", true);
            peers.open(1, &allow)?;
            peers.open(2, &sibling)?;
            assert!(matches!(peers.decide(1, &allow, Some(10))?, Decision::Allowed));
            assert!(matches!(peers.decide(2, &sibling, Some(20))?, Decision::Allowed));
            peers.open(3, &allow)?;
            peers.open(4, &allow)?;
            assert!(matches!(peers.decide(3, &allow, None)?, Decision::Cancelled));
            assert!(matches!(peers.decide(3, &allow, Some(30))?, Decision::Stale));
        }
        let store = Store::open(root.path())?;
        let peers = DiscordPeers(&store);
        let allow = request("71:42:77:88", true);
        let revoke = request("71:42:77:88", false);
        assert!(!peers.allowed(&allow.scope, "81", 10)?);
        assert!(peers.allowed(&allow.scope, "81", 11)?);
        assert!(!peers.allowed(&allow.scope, "82", 11)?);
        peers.open(5, &revoke)?;
        assert!(matches!(peers.decide(5, &revoke, Some(50))?, Decision::Removed));
        assert!(matches!(peers.decide(4, &allow, Some(51))?, Decision::Stale));
        assert!(!peers.allowed(&allow.scope, "81", 52)?);
        assert!(peers.allowed("71:42:77:90", "81", 52)?);
        Ok(())
    }

    #[test]
    fn discord_peer_revocation_fences_late_live_and_history_admission() -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path())?;
        let peers = DiscordPeers(&store);
        let mut request = PeerRequest { scope: "71:42:77:88".into(), bot: "81".into(), allow: true };
        peers.open(1, &request)?;
        assert!(matches!(peers.decide(1, &request, Some(10))?, Decision::Allowed));
        let route = json!({"platform":"discord","accountId":"71","authorityId":"42","guildId":"77",
            "channelId":"88","threadId":null});
        let event = |id: &str| json!({"kind":"discord-peer-message","input":{
            "id":format!("discord:71:{id}:original"), "messageId":id, "route":route,
            "discordPeerBotId":"81","text":"Collaboration request","attachments":[]
        }});
        // Both ingress paths have already observed the grant but have not
        // published these candidates while their Discord lookups were pending.
        assert!(peers.allowed(&request.scope, "81", 20)?);
        assert!(store.admit(&event("200"))?);
        let stale_live = event("201");
        let stale_history = event("202")["input"].clone();
        request.allow = false;
        peers.open(2, &request)?;
        assert!(matches!(peers.decide(2, &request, Some(30))?, Decision::Removed));
        assert!(!store.admit(&stale_live)?);
        assert!(store.ordered_history(&route, None, vec![stale_history])?.is_empty());
        assert_eq!(store.pending()?, 1);
        Ok(())
    }
}
