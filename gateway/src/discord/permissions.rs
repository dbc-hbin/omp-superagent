use std::collections::HashSet;

use serde::Deserialize;
use twilight_model::{channel::ChannelType, guild::Permissions, id::{Id, marker::RoleMarker}};
use twilight_util::permission_calculator::PermissionCalculator;

use super::rest::{Rest, broken};
use super::{Effect, EffectError, State, model::Channel};

pub(super) const VIEW_CHANNEL: u64 = Permissions::VIEW_CHANNEL.bits();
pub(super) const SEND_MESSAGES: u64 = Permissions::SEND_MESSAGES.bits();
pub(super) const EMBED_LINKS: u64 = Permissions::EMBED_LINKS.bits();
pub(super) const READ_HISTORY: u64 = Permissions::READ_MESSAGE_HISTORY.bits();
pub(super) const MANAGE_THREADS: u64 = Permissions::MANAGE_THREADS.bits();
pub(super) const CREATE_PUBLIC_THREADS: u64 = Permissions::CREATE_PUBLIC_THREADS.bits();
pub(super) const SEND_IN_THREADS: u64 = Permissions::SEND_MESSAGES_IN_THREADS.bits();

#[derive(Deserialize)]
struct Guild {
    id: String,
    owner_id: String,
}

#[derive(Deserialize)]
struct Member {
    user: super::model::User,
    roles: HashSet<Id<RoleMarker>>,
}

#[derive(Deserialize)]
struct Role {
    id: Id<RoleMarker>,
    permissions: Permissions,
}

fn effective(channel: &Channel, guild: &Guild, member: &Member, roles: &[Role]) -> Effect<u64> {
    let guild_id = guild.id.parse().map_err(|_| broken("Discord guild identity is invalid"))?;
    let user_id = member.user.id.parse().map_err(|_| broken("Discord member identity is invalid"))?;
    let owner_id = guild.owner_id.parse().map_err(|_| broken("Discord owner identity is invalid"))?;
    let everyone = roles.iter().find(|role| role.id == Id::cast(guild_id))
        .ok_or_else(|| broken("Discord default role is missing"))?;
    let granted: Vec<_> = roles.iter().filter(|role| member.roles.contains(&role.id))
        .map(|role| (role.id, role.permissions)).collect();
    if granted.len() != member.roles.len() {
        return Err(broken("Discord guild role list did not match the authenticated member"));
    }
    Ok(PermissionCalculator::new(guild_id, user_id, everyone.permissions, &granted)
        .owner_id(owner_id)
        .in_channel(ChannelType::from(channel.kind), &channel.permission_overwrites)
        .bits())
}

pub(super) fn has(permissions: u64, required: u64) -> bool {
    permissions & required == required
}

impl State {
    pub(super) async fn permissions(&self, parent: &Channel) -> Effect<u64> {
        let account = &self
            .identity
            .get()
            .ok_or_else(|| broken("Discord bot has not authenticated"))?
            .account;
        guild_permissions(&self.rest, parent, account).await
    }
}

pub(super) async fn guild_permissions(
    rest: &Rest,
    channel: &Channel,
    account: &str,
) -> Effect<u64> {
    let guild = channel
        .guild_id
        .as_deref()
        .ok_or_else(|| EffectError::rejected("Discord guild permission check requires a guild"))?;
    let guild_url = format!("guilds/{guild}");
    let member_url = format!("guilds/{guild}/members/{account}");
    let roles_url = format!("guilds/{guild}/roles");
    let (group, member, roles) = tokio::try_join!(
        rest.get::<Guild>(&guild_url),
        rest.get::<Member>(&member_url),
        rest.get::<Vec<Role>>(&roles_url),
    )?;
    if group.id != guild || member.user.id != account {
        return Err(broken(
            "Discord permissions response identity could not be verified",
        ));
    }
    effective(channel, &group, &member, &roles)
}
