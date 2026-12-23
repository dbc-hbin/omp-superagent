#!/usr/bin/env -S bun --no-env-file
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { configuredPlatforms, credentialEnvNames, hostPaths, loadConfig, loadConfigSnapshot, loadConfigSource, loadStateDirectory, parseConfig, requireMessengerCredentials } from "./config/config";
import { discoverInstalledOmp, inspectInstalledOmp } from "./omp/installed-omp";
import { requireHostOwner } from "./omp/host-owner-path";
import { loadCredentials } from "./config/credentials";
import { WORKFLOW_NAMES, type Lane } from "./contracts";
import { useActiveRelease } from "./gateway/release-runtime";

// Keep Host/SDK imports out of setup, doctor and command registration:
// OMP's dotenv loader must not choose their credential sources.
const HELP = `omp-sa — messenger-connected OMP head and independent topic sessions

Usage:
  omp-sa --help                       (also: omp-sa help)
  omp-sa setup --config FILE
  omp-sa start --config FILE
  omp-sa install --config FILE
  omp-sa uninstall --config FILE
  omp-sa status --config FILE
  omp-sa group [REQUEST_ID] --config FILE
  omp-sa stop [main|LANE_ID] --config FILE
  omp-sa doctor --config FILE
  omp-sa discord-commands --config FILE [--apply]
  omp-sa telegram-commands --config FILE [--language CODE] [--apply]
  omp-sa slack-commands --config FILE --manifest-token-env NAME [--apply]
  omp-sa worker add user@host[:port] [--config FILE] [--default | --default-current] [--local-repo PATH]
  omp-sa worker add HOST --direct [--init-paths [--capacity N]] [--remote-command CMD] [--config FILE]
  omp-sa worker init --head-key PUBLIC_KEY [--capacity N] [--repo PATH | --current-repo PATH | --trusted-repo PATH]...
  omp-sa worker init --direct [--allow-paths] [--native-profile] [--repo PATH ...] [--capacity N]
  omp-sa worker list [--config FILE]
  omp-sa worker doctor DESTINATION [--config FILE]

Setup and service lifecycle:
  setup creates FILE interactively, or preserves an existing FILE and prompts for its configured credentials.
  It saves a private FILE.env and sets configured Discord/Telegram bot profile pictures through REST; it does not start bots.
  Managed sessions keep any enabled native OMP memory backend. If the profile has memory off or unset,
  saving setup or starting a managed session sets memory.backend=mnemopi; project and launch overrides are preserved.
  On first setup, if no native Judge model is configured, setup explains how to select one in ordinary OMP
  (/models > Roles > Judge); it does not choose a model for you.
  doctor checks native prerequisites, the effective memory backend and credential presence without changing settings or logging in.
  start launches a detached Gateway and one HEAD, activating ALL configured messengers. No autostart is installed.
  start can return before HEAD can accept work. Check head.ready and head.initialization in the start response
  (gateway.head in status); initial high/middle/low model presets must be verified before queued work runs.
  status shows live Gateway/HEAD readiness when reachable, login launcher status, and saved lane IDs, models and states.
  group reads the private group request inbox, including restricted worktree paths, without starting the bot.
  A saved lane state does not prove its Host is running or that the work completed.
  stop main shuts down the Gateway and HEAD; a busy Host can refuse. Bare CLI stop also targets main.
  stop LANE_ID requests shutdown of just that managed lane Host. It does not delete the lane or its session.
  install enables macOS per-user startup at future login only; requires configured messenger credentials in private FILE.env
  and native settings/authentication under the OS account home. No immediate start or shell environment capture.
  uninstall removes only the owned login launcher; it does not stop an existing Gateway/head or remove credentials/state.

Add a messenger to an existing installation:
  Edit FILE: keep existing blocks and add the desired top-level block with the fields below.
    discord   tokenEnv, ownerId, allowedGuildIds[], allowedChannelIds[]
    telegram  tokenEnv, ownerId, allowedChatIds[]
    slack     botTokenEnv, appTokenEnv, ownerId, teamId, allowedChannelIds[]
    kakao     bridgeUrl, tokenEnv, botUserId, ownerId, chatId (owner 1:1 through an operator-run loopback bridge;
              see docs/kakao-bridge-protocol.md; unofficial automation may violate Kakao's terms)
  Copy the block shape from ${join(import.meta.dir, "../config.example.json")}.
  Use string IDs for the same trusted owner on each platform. Credential fields name variables, never tokens.
  Supply their values in the Gateway environment or private FILE.env (mode 0600). Run doctor before activation.
  Editing FILE does not reload a running service. The next Gateway start activates all configured blocks.
  Other FILE settings: command (stock OMP argv), headCwd, stateDir, maxHosts (includes HEAD),
  maxSubagents (shared budget), idleMs (idle lane eviction), optional model (HEAD startup model).
  headIdleMs: park a fully idle HEAD after this many milliseconds (default 30 minutes; 0 keeps it resident).

Command registration:
discord-commands uses Discord REST only: dry-run by default, with no Gateway or native runtime activation.
--apply exclusively replaces this dedicated bot's GLOBAL commands with supported Superagent commands, deleting obsolete registrations (including Hermes). Guild commands are preserved; shadowing conflicts refuse apply.
telegram-commands configures owner-scoped Telegram command menus; --language selects an optional Telegram language code.
slack-commands configures /superagent-* commands through the app manifest; NAME identifies an app-configuration token environment variable, never a token argument.
All command registration is read-only by default and requires --apply to change remote configuration. No polling, Socket Mode, or native model session is started.
Running a Host requires an installed stock OMP with stdio RPC (rpc-ui), session resume, and extensions.
Same-process native TUI attach is not supported.

Remote workers are opt-in:
  worker add generates a dedicated private key, prints the target init command, and never starts a bot.
  worker init on the target authorizes only the restricted worker command for that public key and those Git roots.
  Use --current-repo to authorize the worker's current checkout; --trusted-repo also permits supported project configuration.
  After verifying the SSH host key separately, rerun worker add to verify and register the worker.
  Use tailscale://user@host[:port] to reach OpenSSH through 'tailscale nc' without a local TCP route.
  IPv6 literals need brackets. The same enrolled key, host-key checks and restricted command apply.
  worker list reads the local verified inventory only; it does not contact endpoints or report live availability.
  worker doctor checks the exact enrolled destination, current slot counts and, for a default worker, the pinned
  checkout's current Git revision. It does not change enrollment, start work, or verify native Host readiness.
  FILE defaults to ./config.local.json for worker add, list and doctor. --default matches a clean commit;
  --default-current uses the approved worker's own checkout. --local-repo requires one of those defaults.
  Direct workers (--direct) use your ordinary SSH login instead of a dedicated forced-command key: an ssh config
  alias or Tailscale SSH host works. worker init --direct enrolls exact Git checkouts without touching
  authorized_keys; worker add --direct verifies and registers it from the head.
  CMD is the worker's omp-sa command line (default omp-sa, e.g. ~/.bun/bin/omp-sa when the non-interactive
  SSH PATH lacks it). For a new path-only direct worker, add --init-paths to initialize and register it
  from HEAD in one command, with no Git checkout on either end. --capacity N allows N disjoint directory
  lanes on a new path policy (default 1). Owner worker-path directives select the worker directory.
  Existing enrollments are not changed by initialization.
  --native-profile is an immutable opt-in on a new --allow-paths enrollment: only explicit worker-path lanes
  then run the stock child with the account's own OMP config, credentials, project extensions and .env.

Owner controls in chat (not shell commands):
  Send /help in Discord or Telegram. In Slack messages replace / with ! (e.g. !help, !status);
  registered Slack commands use /superagent-* (e.g. /superagent-status).
  /status, /context, /usage     Inspect HEAD state, context or usage without starting a model turn.
  sa-dashboard                 Private Discord channel with automatically updated HEAD/lane status, quotas and schedules.
  /usage-reset (Discord)       List saved reset tickets; choose an account then confirm to spend one.
                               Telegram: /usage reset. Slack: !usage reset or /superagent-usage reset.
  /model [list|provider/id]     Inspect or select the shared HEAD model. Changes require an idle HEAD.
  /model preset [list|NAME]     Inspect or select an OMP preset.
    OMP HEAD saves /model text and menu selections as global defaults after session verification.
    Direct selections change only the default model. Presets save their roles and thinking level.
    Append --session to provider/id or NAME to skip saving. --global is the default.
    Natural-language changes, lane selections and /effort do not save global defaults.
    AGY model selections affect only the AGY session and never save to OMP.
  /effort [LEVEL]               Inspect or change HEAD thinking effort; existing lanes keep their settings.
  /fast                        Open the HEAD fast tier menu; select a mode and press Confirm.
  /compact [instructions]       Compact idle HEAD context, optionally with multiline instructions.
  /cron [help]                  Schedule and manage one-time or recurring jobs in this conversation.
  /cron pr-add "every 5m" OWNER/REPO  Review new external PRs and comment on GitHub (allowed Discord or Slack parent).
  /cron pr-mode JOB_OR_OWNER/REPO review|fix|merge  Optional shortcut for comment only, safe fix, or gated merge.
    The owner can ask HEAD in the original parent channel: "Review new PRs for OWNER/REPO but don't fix or merge."
  /new [request], /main         Start a topic or return to the main topic in the owner's DM.
  /stop [head|LANE_ID]          Stop work, not the service. Pause the bound lane, or reply to select a
                                pending placement or active request. Use /stop head for the global stop.
  /resume                       Resume the lane bound to this chat, not HEAD.
  /repair                       Diagnose and report; restore a missing private logs directory if verified.
                                Uses the existing OMP login and closes automatically. /repair close interrupts.
  /restart                      Interrupt HEAD work and restart Gateway and HEAD with the same session and
                                memory profile. Independent lanes stay running; interrupted prompts are not replayed.
  /reset                        Stop AGY HEAD work and start a fresh conversation without deleting the previous one.
                                Gateway and lanes keep running. OMP HEAD refuses this command.
  /resolve [INPUT_ID]           Inspect a submitted HEAD request by exact ID in its original chat, without replay.
                                For uncertain requests, close one as cancelled; specify its ID if several are held.
  /resolve --stop INPUT_ID      Confirm a current offer in this chat to interrupt only that HEAD request.
  /resolve --lane INPUT_ID      Close one exact uncertain input in this chat's bound lane, without replay.

Capabilities to request from HEAD in chat (not CLI subcommands):
  Lanes and threads: ask HEAD to start, inspect, steer, pause, resume or close an independent lane,
    select its model/preset, or inspect and update its Discord thread or forum tags.
  Monitoring: ask HEAD to watch a GitHub PR's reviews/CI, or a managed lane's progress, stalls and closure.
    PRs require gh read access. Ask for status or stop the watch in the same conversation; a watch never merges or resumes work.
  Bot presence: ask Discord HEAD to keep the bot online, show its presence or turn the indicator off without stopping intake.
    Slack Socket Mode bot presence is set in Slack app settings; Telegram Bot API does not expose online presence.
  Scheduled jobs: explicitly ask HEAD in plain language to schedule a task; manage it with /cron in the same chat.
  Decisions: ask HEAD to request an owner decision, list pending decisions, inspect one or withdraw it.
  Discord channel context: ask HEAD to inspect channel/thread context or set, list or clear a local purpose
    note. Notes do not edit Discord's channel description or authorize work.
  Workflows: begin a request with one of: ${WORKFLOW_NAMES.filter(name => name !== "jevify").join(", ")}.
    For batch judging against one rubric, begin with lowercase jevify (not /jevify).
  Operations guide and native tool names: ${join(import.meta.dir, "../docs/OPERATIONS.md")}

Add Discord voice using a Codex subscription (optional; no API key or paid fallback):
  In FILE, set discord.voice to the object below. Preserve the existing discord owner, token and allowlists.
  Replace the IDs with Discord snowflakes (strings). Both channels must be in an allowed guild;
  restrict the voice channel to the owner and bot, and include the text channel in discord.allowedChannelIds.
  {"auth":"subscription","channelId":"VOICE_CHANNEL_ID","textChannelId":"TEXT_CHANNEL_ID","voice":"cove","maxSessionSeconds":300}
  Do not include apiKeyEnv, model or backendModel in this object.

  As the OS user running the Gateway (macOS/Linux):
    codex login                         # Sign in with an eligible ChatGPT account, not an API key.
    omp-sa doctor --config FILE        # Checks config without connecting; does not verify voice entitlement.
  The Gateway includes WebRTC; no Python environment is required. The next Gateway start loads
  the change. Configuration alone does not start a call.

Alternative: Discord voice with separately billed OpenAI Live API (no Codex login):
  Use the same channel allowlists. Set discord.voice to an API object instead of the subscription object:
  {"auth":"api","channelId":"VOICE_CHANNEL_ID","textChannelId":"TEXT_CHANNEL_ID","voice":"marin","maxSessionSeconds":300,"model":"gpt-live-1","backendModel":"gpt-6-luna","apiKeyEnv":"SUPERAGENT_VOICE_OPENAI_KEY"}
  Choose models and a voice available to your account. Put the key in the named environment variable or FILE.env,
  not in JSON; never reuse a messenger token. Omitting auth selects the existing API mode, not subscription.

  Owner commands are ordinary Discord messages in the configured text channel, not CLI or registered slash commands:
    /voice start        Join the configured voice channel first, then start a conversation without work drafts.
    /voice start work   Start a new call that may publish spoken work drafts in this text channel.
    /voice start share  Subscription only: start a new call that may publish one draft within one minute of readiness.
    /voice work off     Revoke posting and invalidate any unconfirmed draft without ending the call.
    /voice confirm      Reply to the exact posted draft to submit it to HEAD. Separate approvals still apply.
    /voice stop         End the call. Only a new call can enable work drafts.
  Live answers ordinary conversation by voice. HEAD replies only in Discord text.
  Full guide: ${join(import.meta.dir, "../docs/discord-voice.md")}
`;

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function commandFlags(args: string[], usage: string, toggles: string | readonly string[], valueFlags: string[], marker?: string) {
  const values = new Map<string, string>();
  const allowed = typeof toggles === "string" ? [toggles] : toggles;
  let toggle: string | undefined;
  let marked = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (marker !== undefined && flag === marker) {
      if (marked) throw new Error(usage);
      marked = true;
      continue;
    }
    if (allowed.includes(flag)) {
      if (toggle) throw new Error(usage);
      toggle = flag;
      continue;
    }
    const value = args[++i];
    if (!valueFlags.includes(flag) || values.has(flag) || !value || value.startsWith("-")) throw new Error(usage);
    values.set(flag, value);
  }
  if (marker !== undefined && !marked) throw new Error(usage);
  return { enabled: toggle !== undefined, toggle, values };
}

async function workerCommand(args: string[]): Promise<void> {
  const [verb, ...operands] = args;
  switch (verb) {
    case undefined:
    case "--help":
      if (operands.length === 0) { console.log(HELP); return; }
      throw new Error("Usage: omp-sa worker --help");
    case "add": {
      const usage = "Usage: omp-sa worker add user@host[:port] [--config FILE] [--default | --default-current] [--local-repo PATH]";
      const [destination, ...flags] = operands;
      if (!destination || destination.startsWith("-")) throw new Error(usage);
      if (flags.includes("--direct")) {
        const directUsage = "Usage: omp-sa worker add HOST --direct [--init-paths [--capacity N]] [--remote-command CMD] [--config FILE]";
        const { enabled: initPaths, values } = commandFlags(flags, directUsage, "--init-paths",
          ["--config", "--remote-command", "--capacity"], "--direct");
        const capacity = values.get("--capacity");
        if (capacity !== undefined && (!initPaths || !/^[1-9][0-9]*$/.test(capacity) || Number(capacity) > 128))
          throw new Error(directUsage);
        const config = await loadConfig(values.get("--config") ?? "config.local.json");
        const { addDirectWorker } = await import("./worker/worker-registration");
        const { workerDescribe } = await import("./worker/worker-wire");
        printJson(await addDirectWorker({ destination, stateDir: config.stateDir,
          ...(initPaths && { initPaths: { capacity: capacity === undefined ? undefined : Number(capacity) } }),
          ...(values.has("--remote-command") ? { remoteCommand: values.get("--remote-command") } : {}) }, workerDescribe));
        return;
      }
      const { toggle, values } = commandFlags(flags, usage, ["--default", "--default-current"], ["--config", "--local-repo"]);
      const localRepo = values.get("--local-repo");
      if (localRepo && !toggle) throw new Error(usage);
      const config = await loadConfig(values.get("--config") ?? "config.local.json");
      const { addWorker } = await import("./worker/worker-registration");
      const { workerDescribe } = await import("./worker/worker-wire");
      const result = await addWorker({ destination, stateDir: config.stateDir,
        ...(toggle === "--default" && { defaultRepositoryRoot: localRepo ?? config.headCwd }),
        ...(toggle === "--default-current" && { defaultCurrentRepositoryRoot: localRepo ?? config.headCwdSource ?? config.headCwd }),
      }, workerDescribe);
      printJson(result);
      if (result.status === "pending" && result.verificationError) process.exitCode = 1;
      return;
    }
    case "list":
    case "doctor": {
      const doctor = verb === "doctor";
      const usage = `Usage: omp-sa worker ${verb}${doctor ? " user@host[:port]" : ""} [--config FILE]`;
      const destination = doctor ? operands[0] : undefined;
      if (doctor && (!destination || destination.startsWith("-"))) throw new Error(usage);
      const flags = doctor ? operands.slice(1) : operands;
      const [flag, file] = flags;
      if (flags.length !== 0 && (flags.length !== 2 || flag !== "--config" || !file || file.startsWith("-")))
        throw new Error(usage);
      const stateDir = await loadStateDirectory(file ?? "config.local.json");
      const { workerInventory, workerDoctor } = await import("./worker/worker-doctor");
      if (destination) {
        const report = await workerDoctor(stateDir, destination);
        printJson(report);
        if (report.status === "blocked") process.exitCode = 1;
      } else {
        printJson(workerInventory(stateDir));
      }
      return;
    }
    case "init": {
      const direct = operands[0] === "--direct";
      const serve = direct && operands.at(-1) === "--serve";
      const usage = direct ? "Usage: omp-sa worker init --direct [--allow-paths] [--native-profile] [--repo PATH ...] [--capacity N]"
        : "Usage: omp-sa worker init --head-key PUBLIC_KEY [--capacity N] [--repo PATH | --current-repo PATH | --trusted-repo PATH]...";
      let headKey: string | undefined;
      let slots: number | undefined;
      let pathPlacement: true | undefined;
      let nativeProfile: true | undefined;
      const repositories: string[] = [];
      const currentRepositories: string[] = [];
      const trustedRepositories: string[] = [];
      for (let index = direct ? 1 : 0; index < operands.length - Number(serve);) {
        if (direct && operands[index] === "--allow-paths" && !pathPlacement) {
          pathPlacement = true;
          index++;
          continue;
        }
        if (direct && operands[index] === "--native-profile" && !nativeProfile) {
          nativeProfile = true;
          index++;
          continue;
        }
        const [flag, value] = [operands[index], operands[index + 1]];
        index += 2;
        if (!value || value.startsWith("-")) throw new Error(usage);
        if (!direct && flag === "--head-key" && headKey === undefined) headKey = value;
        else if (flag === "--capacity" && slots === undefined && /^[1-9][0-9]*$/.test(value)) slots = Number(value);
        else if (flag === "--repo") repositories.push(value);
        else if (!direct && flag === "--current-repo") currentRepositories.push(value);
        else if (!direct && flag === "--trusted-repo") trustedRepositories.push(value);
        else throw new Error(usage);
      }
      if ((!direct && !headKey) || (!pathPlacement && !(repositories.length + currentRepositories.length + trustedRepositories.length)))
        throw new Error(usage);
      if (nativeProfile && !pathPlacement) throw new Error(usage);
      if (serve && (!pathPlacement || repositories.length || nativeProfile)) throw new Error(usage);
      if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Worker init requires macOS or Linux");
      const { workerPublicKey } = await import("./worker/worker-registration");
      const publicKey = headKey ? workerPublicKey(headKey) : undefined;
      const { workerManagedSuperkitPath } = await import("./worker/worker-profile");
      await requireHostOwner();
      await workerManagedSuperkitPath([]);
      const checkExecutable = (executable: string, env: Record<string, string>) =>
        inspectInstalledOmp([executable], [], env, "/");
      if (!publicKey) {
        const { directWorkerPaths, initDirectWorker } = await import("./worker/worker-direct");
        const policy = await initDirectWorker(homedir(), {
          executable: discoverInstalledOmp(), repositories, capacity: slots, checkExecutable, pathPlacement, nativeProfile,
        });
        // Bootstrap keeps the ordinary describe protocol on stdin and stdout.
        if (serve) {
          const { execWorkerBridge } = await import("./worker/worker-bridge");
          return execWorkerBridge(policy, directWorkerPaths(homedir()).path);
        }
        const { workerId, stateDir, repos, capacity, command } = policy;
        printJson({ status: "initialized", transport: "direct", workerId, stateDir, repos, capacity, command: command[0],
          ...(pathPlacement && { pathPlacement }), ...(nativeProfile && { nativeProfile }) });
        return;
      }
      const { enrollWorker } = await import("./worker/worker-enrollment");
      const { workerId, stateDir, repos, capacity } = await enrollWorker({
        home: homedir(), headKey: publicKey, repositories, currentRepositories, trustedRepositories, capacity: slots,
        executable: discoverInstalledOmp(),
        checkExecutable,
      });
      printJson({ status: "initialized", workerId, stateDir, repos, capacity });
      return;
    }
    case "serve": {
      if (operands.length === 1 && operands[0] === "--direct") {
        // Run by the account's ordinary SSH login; the policy comes from worker init --direct.
        const { directWorkerPaths, readDirectWorkerPolicy } = await import("./worker/worker-direct");
        const policy = readDirectWorkerPolicy(homedir());
        if (!policy) throw new Error("No direct worker policy; use worker add HOST --direct --init-paths on HEAD, or run worker init --direct on this worker");
        const { execWorkerBridge } = await import("./worker/worker-bridge");
        return execWorkerBridge(policy, directWorkerPaths(homedir()).path);
      }
      const [flag, path] = operands;
      if (operands.length !== 2 || flag !== "--policy" || !path || !isAbsolute(path) ||
          process.env.SSH_ORIGINAL_COMMAND !== "omp-sa-worker-v1")
        throw new Error("Worker serve requires the enrolled SSH forced command");
      const { readWorkerPolicy } = await import("./worker/worker-enrollment");
      const policy = readWorkerPolicy(homedir(), path);
      const { execWorkerBridge } = await import("./worker/worker-bridge");
      return execWorkerBridge(policy, path);
    }
    default:
      throw new Error("Usage: omp-sa worker add|init|list|doctor (see omp-sa worker --help)");
  }
}

async function loadReleaseCommandConfig(path: string, args: string[]) {
  const source = await loadConfigSource(path);
  if (import.meta.main) await useActiveRelease({
    configPath: source.path, stateDir: source.stateDir, sourceHash: source.sourceHash,
  }, args);
  return { config: parseConfig(source.value, source.path), sourceHash: source.sourceHash };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === "worker") { await workerCommand(args.slice(1)); return; }
  if (!args.length || args.includes("--help") || args[0] === "help") { console.log(HELP); return; }
  const [command, operand] = args;
  if (!["setup", "start", "install", "uninstall", "status", "group", "stop", "doctor", "discord-commands", "telegram-commands", "slack-commands"].includes(command)) throw new Error(`Unknown command: ${command}`);
  const configAt = args.indexOf("--config");
  const configFile = args[configAt + 1];
  if (configAt < 0 || !configFile) throw new Error("--config FILE is required");
  const optionalTargetArgs = (configAt === 1 && args.length === 3) ||
    (configAt === 2 && args.length === 4 && !operand?.startsWith("-"));
  if (command === "stop" && !optionalTargetArgs)
    throw new Error("Usage: omp-sa stop [main|LANE_ID] --config FILE");
  if (command === "stop" && (configAt === 1 || operand === "main")) {
    const { stopGateway } = await import("./gateway/gateway-native");
    await stopGateway({ stateDir: await loadStateDirectory(configFile) });
    console.log("Gateway and supervised main host accepted graceful shutdown.");
    return;
  }
  if (command === "install" || command === "uninstall") {
    if (args.length !== 3 || configAt !== 1 || configFile.startsWith("-"))
      throw new Error(`Usage: ${command} --config FILE`);
    const { installAutostart, uninstallAutostart } = await import("./operator/autostart");
    const path = resolve(configFile);
    printJson(command === "install" ? await installAutostart(await loadConfig(path)) :
      await uninstallAutostart({ path, stateDir: await loadStateDirectory(path) }));
    return;
  }
  if (command === "setup") {
    const { setup } = await import("./operator/setup");
    await setup(configFile);
    return;
  }
  if (command === "discord-commands" || command === "telegram-commands" || command === "slack-commands") {
    const valueFlags = ["--config"];
    let extra = "";
    if (command === "telegram-commands") {
      valueFlags.push("--language");
      extra = " [--language CODE]";
    } else if (command === "slack-commands") {
      valueFlags.push("--manifest-token-env");
      extra = " --manifest-token-env NAME";
    }
    const usage = `Usage: ${command} --config FILE${extra} [--apply]`;
    const { enabled: apply, values } = commandFlags(args.slice(1), usage, "--apply", valueFlags);
    const required = (flag: string) => {
      const value = values.get(flag);
      if (!value) throw new Error(usage);
      return value;
    };
    const configPath = required("--config");
    const slack = command === "slack-commands" ? { apply, manifestTokenEnv: required("--manifest-token-env") } : undefined;
    // Use the same release's operator binary and command catalog as its Gateway.
    const { config } = await loadReleaseCommandConfig(configPath, args);
    let report: unknown;
    if (slack) {
      const { registerSlackCommands } = await import("./messaging/slack-command-registration");
      report = await registerSlackCommands(config, slack);
    } else if (command === "discord-commands") {
      const { registerDiscordCommands } = await import("./messaging/discord-command-registration");
      report = await registerDiscordCommands(config, { apply });
    } else {
      const { registerTelegramCommands } = await import("./messaging/telegram-command-registration");
      report = await registerTelegramCommands(config, { apply, languageCode: values.get("--language") });
    }
    printJson(report);
    if (report && typeof report === "object" && "status" in report && report.status === "blocked") process.exitCode = 1;
    return;
  }
  const target = operand && !operand.startsWith("-") ? operand : "main";
  const { config, sourceHash } = command === "doctor" || command === "start" && target === "main"
    ? await loadReleaseCommandConfig(configFile, args)
    : await loadConfigSnapshot(configFile);
  if (command === "group") {
    if (!optionalTargetArgs) throw new Error("Usage: group [REQUEST_ID] --config FILE");
    const { groupRequests } = await import("./group/group-access");
    printJson(groupRequests(config.stateDir, configAt === 2 ? operand : undefined));
    return;
  }
  if (command === "doctor") {
    const { requireGateway } = await import("./gateway/gateway-native");
    const { inspectManagedMemory, memoryBlockReason } = await import("./omp/managed-memory");
    loadCredentials(config);
    const omp = await inspectInstalledOmp(config.command, credentialEnvNames(config));
    const memory = await inspectManagedMemory(config);
    printJson({
      config: config.path, command: config.command, headCwd: config.headCwd,
      omp, hostOwnerExecutable: await requireHostOwner(), gatewayExecutable: await requireGateway(), nativeTuiAttach: false,
      maxHosts: config.maxHosts, maxSubagents: config.maxSubagents,
      platforms: configuredPlatforms(config),
      credentials: Object.fromEntries(credentialEnvNames(config).map(name => [name, Boolean(process.env[name])])),
      memory,
      ...(memory.status === "enabled" ? {} : { memoryBlock: memoryBlockReason(memory) }),
      messengersActivated: false,
    });
    if (memory.status !== "enabled") process.exitCode = 1;
    return;
  }
  if (command === "start" && target === "main") {
    loadCredentials(config);
    // Only pass validated messenger credentials to the native launcher.
    requireMessengerCredentials(config);
    const { gatewayPaths } = await import("./gateway/gateway-protocol");
    const { launchGateway } = await import("./gateway/gateway-native");
    // Native launch must use the same config that selected (or ruled out) a release.
    const status = await launchGateway(config, sourceHash);
    const paths = gatewayPaths(config);
    printJson({ ...status, gatewaySocketPath: paths.socketPath, gatewayLogPath: paths.logPath,
      note: "Gateway owns messenger transports. Explicit start may return while initialization is checking/running or blocked. head.ready requires verified native high/middle/low presets; head.initialization reports setup/recovery state separately from approval-reconciled intake readiness. Ordinary input remains durably queued until initialization completes." });
    return;
  }

  const { readLaneRows, lanePlacement } = await import("./lane/lane-rows");
  const { openSqliteReader } = await import("@oh-my-pi/pi-utils/sqlite");
  function laneRows(stateDir: string): Lane[] {
    const path = join(stateDir, "coordination.sqlite");
    if (!existsSync(path)) return [];
    using db = openSqliteReader(path);
    return readLaneRows(db);
  }
  if (command === "status") {
    const { gatewayStatus } = await import("./gateway/gateway-protocol");
    const { autostartStatus } = await import("./operator/autostart");
    const { listWorkers } = await import("./worker/worker-registration");
    printJson({
      gateway: await gatewayStatus(config),
      autostart: await autostartStatus(config),
      main: { socketPath: hostPaths(config, "main").socketPath },
      workers: listWorkers(config.stateDir).map(({ destination, description, defaultRepository }) =>
        ({ destination, ...description, default: !!defaultRepository, ...(defaultRepository ? { defaultRepository } : {}) })),
      lanes: laneRows(config.stateDir).map(l => ({
        id: l.id, title: l.title, cwd: l.cwd, workState: l.workState,
        model: l.model, modelReason: l.modelReason, modelPreset: l.modelPreset,
        recordedRuntimeState: l.runtimeState, sessionId: l.sessionId, socketPath: l.socketPath,
        placement: lanePlacement(l),
      })),
      note: "Gateway/head readiness is live when reachable. Lane records are not a completion guarantee; workers are last verified, not live probes.",
    });
    return;
  }
  const lane = laneRows(config.stateDir).find(record => record.id === target);
  if (!lane) throw new Error("Unknown managed lane");
  if (command !== "stop") throw new Error("start only activates the Gateway/main service; lanes remain head-owned");
  const { stopManagedLane } = await import("./operator/stop-lane");
  await stopManagedLane(config, lane);
  console.log(`Host ${target} accepted graceful shutdown.`);
}

if (import.meta.main) {
  await main().catch(error => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
