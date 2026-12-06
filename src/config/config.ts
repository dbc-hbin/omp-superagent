import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { physicalRoute, type Platform, type Route } from "../contracts";
import { resolveOmpCommand } from "../omp/installed-omp";
import { groupRoom, parseGroupRooms, type GroupRoom } from "../group/group-policy";
import { MESSENGER_COMMAND_CATALOG } from "../messaging/messenger-commands";

export interface DiscordConfig {
  tokenEnv: string;
  ownerId: string;
  allowedGuildIds: string[];
  allowedChannelIds: string[];
  readonly requireAddressing?: boolean;
  readonly editProgressInPlace?: boolean;
  readonly allowCrossChannelThreads?: boolean;
  readonly crossChannelThreadScope?: "allowlist" | "guild";
  voice?: DiscordVoiceConfig;
  readonly chips?: DiscordChips;
}

export interface DiscordChipOption {
  readonly name: string;
  readonly description: string;
}

/** Owner shortcuts registered as Discord application commands; each expands to ordinary owner text. */
export interface DiscordChips {
  readonly requestOption: DiscordChipOption;
  readonly skillOption: DiscordChipOption;
  readonly commands: readonly ({ readonly name: string; readonly description: string }
    & ({ readonly prefix: string } | { readonly skills: readonly string[] }))[];
}

type DiscordVoiceSessionConfig = {
  readonly channelId: string;
  readonly textChannelId: string;
  readonly voice: string;
  readonly maxSessionSeconds: number;
};

export type DiscordVoiceConfig = DiscordVoiceSessionConfig & (
  | {
      readonly auth?: "api";
      readonly apiKeyEnv: string;
      readonly model: string;
      readonly backendModel: string;
    }
  | {
      readonly auth: "subscription";
      readonly apiKeyEnv?: never;
      readonly model?: never;
      readonly backendModel?: never;
    }
);

export interface TelegramConfig {
  tokenEnv: string;
  ownerId: string;
  allowedChatIds: string[];
}

/**
 * KakaoTalk through an operator-run loopback bridge that owns the logged-in Kakao
 * session (docs/kakao-bridge-protocol.md). Owner one-to-one chat only.
 */
export interface KakaoConfig {
  bridgeUrl: string;
  tokenEnv: string;
  botUserId: string;
  ownerId: string;
  chatId: string;
}

export interface SlackConfig {
  botTokenEnv: string;
  appTokenEnv: string;
  ownerId: string;
  teamId: string;
  allowedChannelIds: string[];
  readonly requireAddressing?: boolean;
  readonly allowCrossChannelThreads?: boolean;
  readonly editProgressInPlace?: boolean;
}

export const DEFAULT_HEAD_IDLE_MS = 30 * 60 * 1000;

export interface Config {
  path: string;
  stateDir: string;
  headCwd: string;
  readonly headCwdSource?: string;
  command: string[];
  maxHosts: number;
  maxSubagents: number;
  idleMs: number;
  readonly headIdleMs?: number;
  readonly remoteMemorySync?: boolean;
  model?: string;
  discord?: DiscordConfig;
  telegram?: TelegramConfig;
  slack?: SlackConfig;
  kakao?: KakaoConfig;
  groupRooms?: readonly GroupRoom[];
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}
function integer(value: unknown, name: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${name} must be an integer >= ${minimum}`);
  return value as number;
}
function ids(value: unknown, name: string, pattern = /^\d+$/): string[] {
  if (!Array.isArray(value) || !value.every(v => typeof v === "string" && pattern.test(v)))
    throw new Error(`${name} must be an array of valid platform IDs`);
  return [...new Set(value)];
}

function id(value: unknown, name: string, pattern: RegExp): string {
  const result = text(value, name);
  if (!pattern.test(result)) throw new Error(`${name} is not a valid platform ID`);
  return result;
}

function tokenEnv(value: unknown, name: string): string {
  const result = text(value, name);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(result)) throw new Error(`${name} must name an environment variable`);
  return result;
}

// Discord's chat-input naming rule, restricted to scripts without case.
const discordCommandName = /^[-_\p{L}\p{N}]{1,32}$/u;

function discordName(value: unknown, name: string): string {
  const result = text(value, name);
  if (!discordCommandName.test(result) || result !== result.toLowerCase())
    throw new Error(`${name} must be a lowercase Discord command name of at most 32 characters`);
  return result;
}

function discordDescription(value: unknown, name: string): string {
  const result = text(value, name);
  if (result.trim() !== result || [...result].length > 100) throw new Error(`${name} must be trimmed and at most 100 characters`);
  return result;
}

function chipOption(value: unknown, name: string, fallback: DiscordChipOption): DiscordChipOption {
  if (value === undefined) return fallback;
  const option = record(value, name);
  const unknown = Object.keys(option).find(key => key !== "name" && key !== "description");
  if (unknown !== undefined) throw new Error(`${name}.${unknown} is not supported`);
  return { name: discordName(option.name, `${name}.name`), description: discordDescription(option.description, `${name}.description`) };
}

function parseDiscordChips(value: unknown): DiscordChips {
  const chips = record(value, "discord.chips");
  const unknown = Object.keys(chips).find(key => !["requestOption", "skillOption", "commands"].includes(key));
  if (unknown !== undefined) throw new Error(`discord.chips.${unknown} is not supported`);
  const requestOption = chipOption(chips.requestOption, "discord.chips.requestOption",
    { name: "request", description: "The request to send to Superagent." });
  const skillOption = chipOption(chips.skillOption, "discord.chips.skillOption",
    { name: "skill", description: "The skill that starts the request." });
  if (requestOption.name === skillOption.name) throw new Error("discord.chips option names must differ");
  if (!Array.isArray(chips.commands) || !chips.commands.length || chips.commands.length > 25)
    throw new Error("discord.chips.commands must list 1 to 25 commands");
  const reserved = new Set(MESSENGER_COMMAND_CATALOG.filter(command => !command.platforms || command.platforms.includes("discord"))
    .map(command => command.name));
  const names = new Set<string>();
  const commands = chips.commands.map((entry: unknown, index) => {
    const label = `discord.chips.commands[${index}]`;
    const chip = record(entry, label);
    const unsupported = Object.keys(chip).find(key => !["name", "description", "prefix", "skills"].includes(key));
    if (unsupported !== undefined) throw new Error(`${label}.${unsupported} is not supported`);
    const name = discordName(chip.name, `${label}.name`);
    if (reserved.has(name) || names.has(name)) throw new Error(`${label}.name must not repeat a Superagent command or another chip`);
    names.add(name);
    const description = discordDescription(chip.description, `${label}.description`);
    if ((chip.prefix === undefined) === (chip.skills === undefined))
      throw new Error(`${label} requires exactly one of prefix or skills`);
    if (chip.prefix !== undefined) {
      const prefix = text(chip.prefix, `${label}.prefix`);
      if (prefix.length > 2000) throw new Error(`${label}.prefix must be at most 2000 characters`);
      const control = /^\s*\/(\S+)/u.exec(prefix)?.[1]?.toLowerCase();
      if (control !== undefined && reserved.has(control)) throw new Error(`${label}.prefix must not start with a Superagent command`);
      return { name, description, prefix };
    }
    const skills = chip.skills;
    // Choices select a written workflow or skill keyword, never a Superagent control.
    if (!Array.isArray(skills) || !skills.length || skills.length > 25 || new Set(skills).size !== skills.length
      || !skills.every(skill => typeof skill === "string" && /^[a-z][a-z0-9-]{0,99}$/.test(skill) && !reserved.has(skill)))
      throw new Error(`${label}.skills must list 1 to 25 distinct lowercase skill names that are not Superagent commands`);
    return { name, description, skills: [...skills] as string[] };
  });
  return { requestOption, skillOption, commands };
}

export function configuredPlatforms(config: Config): Platform[] {
  return (["discord", "telegram", "slack", "kakao"] as const).filter(platform => config[platform] !== undefined);
}

export function voiceApiKeyEnv(config: Config): string | undefined {
  const voice = config.discord?.voice;
  switch (voice?.auth) {
    case "api":
    case undefined:
      return voice?.apiKeyEnv;
    case "subscription":
      return undefined;
  }
}

export function credentialEnvNames(config: Config): string[] {
  const voiceKey = voiceApiKeyEnv(config);
  return [...new Set([
    ...(config.discord ? [config.discord.tokenEnv] : []),
    ...(voiceKey === undefined ? [] : [voiceKey]),
    ...(config.telegram ? [config.telegram.tokenEnv] : []),
    ...(config.slack ? [config.slack.botTokenEnv, config.slack.appTokenEnv] : []),
    ...(config.kakao ? [config.kakao.tokenEnv] : []),
  ])];
}

export function requireMessengerCredentials(config: Config): void {
  // Only an explicit API voice session needs its provider key, not text intake.
  const voiceKey = voiceApiKeyEnv(config);
  for (const name of credentialEnvNames(config)) {
    if (name === voiceKey) continue;
    if (!process.env[name]) throw new Error(`Missing messenger credential environment variable ${name}`);
  }
}

/** Configuration policy; each adapter additionally checks authenticated account identity. */
export function authorizeRoute(config: Config, route: Route): boolean {
  if (groupRoom(config, route)) return false;
  if (route.guildId !== null && route.topicId !== undefined
    && (route.platform === "telegram" || route.platform === "discord")) {
    return route.threadId === null && typeof route.topicId === "string" && route.topicId.length > 0 && route.topicId.length <= 128
      && isConfiguredRoute(config, physicalRoute(route));
  }
  return isConfiguredRoute(config, route);
}

/** Transport destination policy is not authorization to use operator controls. */
export function isConfiguredRoute(config: Config, route: Route): boolean {
  if (!route.accountId || !route.channelId || !route.authorityId) return false;
  if (route.topicId !== undefined && (route.guildId !== null || route.threadId !== null || !route.topicId || route.topicId.length > 128)) return false;
  switch (route.platform) {
    case "discord": {
      const policy = config.discord;
      return !!policy && route.authorityId === policy.ownerId &&
        (route.guildId === null ? route.threadId === null :
          policy.allowedGuildIds.includes(route.guildId) && policy.allowedChannelIds.includes(route.channelId));
    }
    case "telegram": {
      const policy = config.telegram;
      return !!policy && route.authorityId === policy.ownerId &&
        (route.guildId === null ? route.channelId === policy.ownerId :
          route.guildId === route.channelId && policy.allowedChatIds.includes(route.channelId));
    }
    case "slack": {
      const policy = config.slack;
      return !!policy && route.authorityId === policy.ownerId &&
        route.accountId.startsWith(`${policy.teamId}:`) &&
        (route.guildId === null ? /^D[A-Z0-9]+$/.test(route.channelId) :
          route.guildId === policy.teamId && policy.allowedChannelIds.includes(route.channelId));
    }
    case "kakao": {
      const policy = config.kakao;
      return !!policy && route.authorityId === policy.ownerId && route.accountId === policy.botUserId
        && route.guildId === null && route.threadId === null && route.channelId === policy.chatId;
    }
  }
}

export async function loadConfig(path: string): Promise<Config> {
  return (await loadConfigSnapshot(path)).config;
}

function stateDirectory(raw: Record<string, unknown>, base: string): string {
  return resolve(base, text(raw.stateDir, "stateDir"));
}

/** Inspect saved inventory even when the head checkout or OMP is unavailable. */
export async function loadStateDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  return stateDirectory(record(await Bun.file(absolute).json(), "config"), dirname(absolute));
}

/** Bind lifecycle authority to the same bytes that produced the normalized configuration. */
export async function loadConfigSnapshot(path: string) {
  const absolute = resolve(path);
  const bytes = await Bun.file(absolute).arrayBuffer();
  return {
    config: parseConfig(await new Blob([bytes]).json(), absolute),
    sourceHash: Bun.CryptoHasher.hash("sha256", bytes, "hex"),
  };
}

/** Validate an in-memory setup candidate with exactly the same policy as a saved config. */
export function parseConfig(value: unknown, path: string): Config {
  const absolute = resolve(path);
  const raw = record(value, "config");
  if (raw.modelPresets !== undefined)
    throw new Error("modelPresets belong to native OMP settings; initialize them through the head, not this application config");
  const discord = raw.discord === undefined ? undefined : record(raw.discord, "discord");
  const telegram = raw.telegram === undefined ? undefined : record(raw.telegram, "telegram");
  const slack = raw.slack === undefined ? undefined : record(raw.slack, "slack");
  const kakao = raw.kakao === undefined ? undefined : record(raw.kakao, "kakao");
  if (!discord && !telegram && !slack && !kakao) throw new Error("Configure at least one messenger: discord, telegram, slack, or kakao");
  const base = dirname(absolute);
  if (!Array.isArray(raw.command) || !raw.command.length ||
      !raw.command.every(v => typeof v === "string" && v.length > 0))
    throw new Error("command must be an argv array for an installed stock OMP executable");
  if (raw.command.some(v => /^(?:--session-settings|--rpc-socket|--model-preset)(?:=|$)/.test(v)) || raw.command[1] === "attach")
    throw new Error("command contains unsupported patched OMP arguments; configure an installed stock OMP executable");
  const configuredCwd = text(raw.headCwd, "headCwd");
  const headCwdSource = isAbsolute(configuredCwd) ? configuredCwd : `${base}/${configuredCwd}`;
  const headCwd = realpathSync.native(headCwdSource);
  if (!lstatSync(headCwd).isDirectory()) throw new Error("headCwd must be a directory");
  const command = resolveOmpCommand(raw.command as string[], process.env.PATH, base);
  const maxHosts = integer(raw.maxHosts, "maxHosts", 2);
  const maxSubagents = integer(raw.maxSubagents, "maxSubagents", maxHosts);
  const discordChannels = discord ? ids(discord.allowedChannelIds, "discord.allowedChannelIds") : [];
  const requireAddressing = discord?.requireAddressing;
  if (requireAddressing !== undefined && typeof requireAddressing !== "boolean")
    throw new Error("discord.requireAddressing must be a boolean");
  const editProgressInPlace = discord?.editProgressInPlace;
  if (editProgressInPlace !== undefined && typeof editProgressInPlace !== "boolean")
    throw new Error("discord.editProgressInPlace must be a boolean");
  const allowCrossChannelThreads = discord?.allowCrossChannelThreads;
  if (allowCrossChannelThreads !== undefined && typeof allowCrossChannelThreads !== "boolean")
    throw new Error("discord.allowCrossChannelThreads must be a boolean");
  const crossChannelThreadScope = discord?.crossChannelThreadScope;
  if (crossChannelThreadScope !== undefined && crossChannelThreadScope !== "allowlist" && crossChannelThreadScope !== "guild")
    throw new Error("discord.crossChannelThreadScope must be allowlist or guild");
  const slackAddressing = slack?.requireAddressing;
  if (slackAddressing !== undefined && typeof slackAddressing !== "boolean")
    throw new Error("slack.requireAddressing must be a boolean");
  const slackCrossChannel = slack?.allowCrossChannelThreads;
  if (slackCrossChannel !== undefined && typeof slackCrossChannel !== "boolean")
    throw new Error("slack.allowCrossChannelThreads must be a boolean");
  const slackProgress = slack?.editProgressInPlace;
  if (slackProgress !== undefined && typeof slackProgress !== "boolean")
    throw new Error("slack.editProgressInPlace must be a boolean");
  if (raw.remoteMemorySync !== undefined && typeof raw.remoteMemorySync !== "boolean")
    throw new Error("remoteMemorySync must be a boolean");
  const voice = discord?.voice === undefined ? undefined : record(discord.voice, "discord.voice");
  let voiceConfig: DiscordVoiceConfig | undefined;
  if (voice) {
    const channelId = id(voice.channelId, "discord.voice.channelId", /^\d+$/);
    const textChannelId = id(voice.textChannelId, "discord.voice.textChannelId", /^\d+$/);
    if (textChannelId === channelId || !discordChannels.includes(textChannelId))
      throw new Error("discord.voice.textChannelId must be a separate, allowed text channel");
    const maxSessionSeconds = integer(voice.maxSessionSeconds, "discord.voice.maxSessionSeconds", 1);
    if (maxSessionSeconds * 1000 > 2 ** 31 - 1) throw new Error("discord.voice.maxSessionSeconds exceeds timer range");
    const session = { channelId, textChannelId, voice: text(voice.voice, "discord.voice.voice"), maxSessionSeconds };
    const auth = voice.auth;
    switch (auth) {
      case "subscription": {
        const unsupported = Object.keys(voice).find(key => key !== "auth" && !Object.hasOwn(session, key));
        if (unsupported !== undefined) throw new Error(`discord.voice.${unsupported} is not supported with subscription auth`);
        voiceConfig = { ...session, auth: "subscription" };
        break;
      }
      case "api":
      case undefined: {
        const apiKeyEnv = tokenEnv(voice.apiKeyEnv, "discord.voice.apiKeyEnv");
        if ([discord?.tokenEnv, telegram?.tokenEnv, slack?.appTokenEnv, slack?.botTokenEnv, kakao?.tokenEnv].includes(apiKeyEnv))
          throw new Error("discord.voice.apiKeyEnv must not name a messenger token");
        voiceConfig = {
          ...session, ...(auth === undefined ? {} : { auth }), apiKeyEnv,
          model: text(voice.model, "discord.voice.model"),
          backendModel: text(voice.backendModel, "discord.voice.backendModel"),
        };
        break;
      }
      default:
        throw new Error('discord.voice.auth must be "api" or "subscription"');
    }
  }
  const config: Config = {
    path: absolute,
    stateDir: stateDirectory(raw, base),
    headCwd,
    ...(headCwdSource !== headCwd && { headCwdSource }),
    command,
    maxHosts,
    maxSubagents,
    idleMs: integer(raw.idleMs, "idleMs", 0),
    headIdleMs: raw.headIdleMs === undefined ? DEFAULT_HEAD_IDLE_MS : integer(raw.headIdleMs, "headIdleMs", 0),
    ...(raw.remoteMemorySync === true && { remoteMemorySync: true }),
    ...(raw.model === undefined ? {} : { model: text(raw.model, "model") }),
    ...(discord ? { discord: {
      tokenEnv: tokenEnv(discord.tokenEnv, "discord.tokenEnv"),
      ownerId: id(discord.ownerId, "discord.ownerId", /^\d+$/),
      allowedGuildIds: ids(discord.allowedGuildIds, "discord.allowedGuildIds"),
      allowedChannelIds: discordChannels,
      requireAddressing: requireAddressing ?? false,
      editProgressInPlace: editProgressInPlace ?? false,
      allowCrossChannelThreads: allowCrossChannelThreads ?? false,
      crossChannelThreadScope: crossChannelThreadScope ?? "allowlist",
      ...(voiceConfig ? { voice: voiceConfig } : {}),
      ...(discord.chips === undefined ? {} : { chips: parseDiscordChips(discord.chips) }),
    } } : {}),
    ...(telegram ? { telegram: {
      tokenEnv: tokenEnv(telegram.tokenEnv, "telegram.tokenEnv"),
      ownerId: id(telegram.ownerId, "telegram.ownerId", /^[1-9]\d*$/),
      allowedChatIds: ids(telegram.allowedChatIds, "telegram.allowedChatIds", /^-\d+$/),
    } } : {}),
    ...(slack ? { slack: {
      botTokenEnv: tokenEnv(slack.botTokenEnv, "slack.botTokenEnv"),
      appTokenEnv: tokenEnv(slack.appTokenEnv, "slack.appTokenEnv"),
      ownerId: id(slack.ownerId, "slack.ownerId", /^[UW][A-Z0-9]+$/),
      teamId: id(slack.teamId, "slack.teamId", /^T[A-Z0-9]+$/),
      allowedChannelIds: ids(slack.allowedChannelIds, "slack.allowedChannelIds", /^[CG][A-Z0-9]+$/),
      requireAddressing: slackAddressing ?? false,
      ...(slackCrossChannel === undefined ? {} : { allowCrossChannelThreads: slackCrossChannel }),
      ...(slackProgress === undefined ? {} : { editProgressInPlace: slackProgress }),
    } } : {}),
    ...(kakao ? { kakao: parseKakao(kakao) } : {}),
  };
  return raw.groupRooms === undefined ? config : { ...config, groupRooms: parseGroupRooms(raw.groupRooms, config, base) };
}

function parseKakao(kakao: Record<string, unknown>): KakaoConfig {
  const kakaoId = /^[1-9]\d{0,19}$/;
  const bridgeUrl = text(kakao.bridgeUrl, "kakao.bridgeUrl");
  let url: URL;
  try { url = new URL(bridgeUrl); } catch { throw new Error("kakao.bridgeUrl must be a URL"); }
  // Literal loopback only: a host name could later resolve elsewhere.
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash)
    throw new Error("kakao.bridgeUrl must be a plain http://127.0.0.1:PORT or http://[::1]:PORT URL");
  const result: KakaoConfig = {
    bridgeUrl,
    tokenEnv: tokenEnv(kakao.tokenEnv, "kakao.tokenEnv"),
    botUserId: id(kakao.botUserId, "kakao.botUserId", kakaoId),
    ownerId: id(kakao.ownerId, "kakao.ownerId", kakaoId),
    chatId: id(kakao.chatId, "kakao.chatId", kakaoId),
  };
  if (result.botUserId === result.ownerId) throw new Error("kakao.botUserId and kakao.ownerId must differ");
  return result;
}

/** No caller can turn a shared/symlink directory into a trusted socket directory. */
export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()))
    throw new Error(`Not an owned directory: ${path}`);
  chmodSync(path, 0o700);
}

export function hostPaths(config: Config, id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid host ID");
  const socketPath = join(config.stateDir, "run", `${id}.sock`);
  if (Buffer.byteLength(socketPath) > 100) throw new Error("stateDir is too long for local Unix sockets; use a shorter private path");
  return {
    socketPath,
    sessionFile: join(config.stateDir, "sessions", id, "session.jsonl"),
    logPath: join(config.stateDir, "logs", `${id}.log`),
  };
}
