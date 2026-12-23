use std::time::Duration;

use anyhow::Result;
use twilight_gateway::{ConfigBuilder, Intents, Shard, ShardId};
use twilight_gateway_queue::InMemoryQueue;
use twilight_model::gateway::{
    connection_info::BotConnectionInfo, payload::outgoing::update_presence::UpdatePresencePayload,
    presence::Status,
};

use super::State;

pub(super) async fn shard(state: &State) -> Result<Shard> {
    let discovery: BotConnectionInfo = state.rest.model(state.rest.sdk.gateway().authed()).await?;
    let limits = discovery.session_start_limit;
    let queue = InMemoryQueue::new(
        limits.max_concurrency, limits.remaining,
        Duration::from_millis(limits.reset_after), limits.total,
    );
    let mut intents = Intents::GUILDS | Intents::GUILD_MESSAGES
        | Intents::DIRECT_MESSAGES | Intents::MESSAGE_CONTENT;
    if state.voice.is_some() { intents |= Intents::GUILD_VOICE_STATES; }
    let config = ConfigBuilder::new(state.rest.token().to_owned(), intents)
        .queue(queue)
        .proxy_url(discovery.url)
        // The SDK reuses this IDENTIFY configuration. Apply the current durable
        // intent after authentication so a later stop never restores stale online.
        .presence(UpdatePresencePayload {
            activities: Vec::new(), afk: false, since: None, status: Status::Invisible,
        })
        .build();
    Ok(Shard::with_config(ShardId::ONE, config))
}
