import type { Route } from "../contracts";
import { commandPrefix } from "../messaging/messenger-commands";
import { prAction } from "../pr/pr-intake-review";

export interface HeadArgs {
  name: "help" | "status" | "stop" | "restart" | "reset" | "context" | "compact" | "usage" | "usage-reset" | "model" | "effort" | "fast" | "resolve" | "cron" | "head";
  argument: string;
  readonly picker?: true;
}

export interface HeadCommand extends HeadArgs {
  readonly preset?: { name?: string; global: boolean; error?: string };
  readonly direct?: { selector: string; global: boolean; query?: string; error?: string };
  readonly readOnly: boolean;
}

export function matchesUsageReset(command: HeadCommand, platform: Route["platform"]): boolean {
  return command.name === "usage-reset"
    ? (platform === "discord" || platform === "slack") && !command.argument
    : platform !== "discord" && command.name === "usage" && command.argument === "reset";
}

export function usageResetHint(platform: Route["platform"]): string {
  return platform === "discord" ? "/usage-reset" : platform === "slack" ? "!usage reset" : "/usage reset";
}

const headControlPattern = /^\/(help|status|stop|restart|reset|context|compact|usage|usage-reset|model|effort|fast|resolve|cron|head)(?:\s+([\s\S]*))?$/;

export function matchHeadControl(text: string, platform: Route["platform"]): HeadArgs | null {
  const match = headControlPattern.exec(text.trim());
  if (!match || match[1] === "usage-reset" && platform !== "discord" && platform !== "slack") return null;
  const name = match[1] as HeadArgs["name"];
  const argument = (match[2] ?? "").trim();
  // PR actions contain only identifiers. Use the same tokens for admission receipts,
  // locking and execution. Never normalize prompt bodies, quoted schedules or newlines.
  return { name, argument: name === "cron" && prAction.test(argument)
    ? argument.replace(/[^\S\r\n\u2028\u2029]+/gu, " ") : argument };
}

export function codeHandledControl(text: string, platform: Route["platform"]): boolean {
  const command = text.trim();
  return /^\/(?:resume|main)(?:\s|$)/.test(command) || matchHeadControl(command, platform) !== null;
}

function modelScope(flag: string | undefined): boolean | undefined {
  if (flag === undefined || flag === "--global") return true;
  if (flag === "--session") return false;
  return undefined;
}

const modelList = /^list(?:\s|$)/;

function headModelCommand(command: HeadArgs): HeadCommand["direct"] {
  if (command.picker) return { selector: command.argument, global: true };
  if (modelList.test(command.argument)) return { selector: "", global: false, query: command.argument.slice(4).trim() };
  if (!command.argument) return { selector: "", global: false };
  // Catalogue identities can contain whitespace. Only a flag starts a new argument.
  const flagAt = command.argument.search(/\s-/);
  const selector = flagAt < 0 ? command.argument : command.argument.slice(0, flagAt).trimEnd();
  const global = modelScope(flagAt < 0 ? undefined : command.argument.slice(flagAt + 1));
  if (global === undefined || selector.startsWith("-") || !/^[^/]+\/[\s\S]+$/.test(selector)) {
    return { selector, global: false, error: "Invalid model syntax. Use /model, /model list, or /model <exact provider/id> [--session|--global]." };
  }
  return { selector, global };
}

function headPresetCommand(command: HeadArgs): HeadCommand["preset"] {
  if (command.picker || command.name !== "model" || !/^preset(?:\s|$)/.test(command.argument)) return undefined;
  const args = command.argument.split(/\s+/).slice(1);
  if (!args.length || args.length === 1 && args[0] === "list") return { global: false };
  const flags = args.filter(argument => argument.startsWith("-"));
  const names = args.filter(argument => !argument.startsWith("-"));
  const global = modelScope(flags[0]);
  if (global === undefined || flags.length > 1 || names.length !== 1 || names[0] === "list") {
    return { global: false, error: "Invalid preset syntax. Use /model preset, /model preset list, or /model preset <exact-name> [--session|--global]." };
  }
  return { global, name: names[0] };
}

export function prepareHeadCommand(command: HeadArgs): HeadCommand {
  const preset = headPresetCommand(command);
  const direct = command.name === "model" && !preset ? headModelCommand(command) : undefined;
  // Resolve must remain reachable while busy. Only an explicit scoped stop
  // confirmation may interrupt native work; that path checks its own fences.
  const readOnly = command.name === "resolve" || ["help", "status", "context"].includes(command.name)
    || command.name === "head" && command.argument !== "omp" && command.argument !== "agy"
    || (command.name === "usage" || command.name === "usage-reset") && !command.picker
    || command.name === "effort" && !command.argument
    || command.name === "fast" && !command.picker
    || !!preset && (!!preset.error || !preset.name)
    || command.name === "model" && !command.picker && (!command.argument || direct?.query !== undefined);
  return { ...command, preset, direct, readOnly };
}

export function headAdmissionCountsAsActivity(command: HeadCommand | null): boolean {
  if (!command || command.name === "resolve") return true;
  if (command.name === "cron")
    return !!command.argument && !/^(?:help|list|show|pr-status)(?:\s|$)/.test(command.argument);
  return !command.readOnly;
}

export function headHelp(platform: Route["platform"], engine: "omp" | "agy", commands?: readonly string[]): string {
  const prefix = commandPrefix(platform);
  return [
    "Supported owner commands (Slack uses ! instead of /, e.g. !status):",
    `Native ${engine.toUpperCase()} workflows: ${commands ? commands.map(name => `/${name}`).join(", ") || "none advertised" : "unavailable"}.`,
    "/help; /status; /context — read current shared HEAD, even while busy; no model turn.",
    ...(platform === "discord" ? ["sa-dashboard — private, automatically updated HEAD/lane activity, remaining quotas and schedules in each allowed server."] : []),
    "/repair — Diagnose and report here. A missing private runtime logs directory can be restored and verified; other faults stay held. The session closes automatically. Use /repair answer <ticket> <value> only if prompted, or /repair close to interrupt. In ordinary Slack messages use !repair.",
    "/usage — view account quotas and reset times from the configured OMP profile and installed AGY CLI; no model turn.",
    `${usageResetHint(platform)}${platform === "slack" ? ", !usage-reset or /superagent-usage-reset" : ""} — list usable saved reset tickets. Choose an account and use Confirm to spend one ticket on it.`,
    ...(engine === "agy" ? [
      "/model and /effort — select ACP-advertised settings for this AGY session.",
      "/reset — start a fresh AGY conversation. Keep the old conversation, Gateway and lanes.",
    ] : [
      ...(["discord", "slack"].includes(platform) ? [`${prefix}model — choose HEAD or the current lane, then choose a provider and model.`] : []),
      "/model and /effort open selection menus. HEAD text commands: /model list [OMP search or @role]; /model <exact provider/id> [--session|--global]; /model preset; /model preset list; /model preset <exact-name> [--session|--global]; /effort <advertised-level> (case-insensitive; unambiguous abbreviations accepted). HEAD changes require idle, unambiguous state.",
      `${platform === "slack" ? "!fast or /superagent-fast" : "/fast"} — show the current HEAD fast tier and open the menu. Select off, on or ultra, then press Confirm. Changes require idle HEAD; faster tiers may cost more.`,
      "OMP HEAD saves /model text and menu selections as global defaults after session verification. Direct selections change only the default model. A named preset saves its roles and thinking level. Append --session to skip saving or --global to request the default explicitly. A failed or unconfirmed save does not undo the session change or trigger a retry.",
      "/compact [instructions] — native shared HEAD compaction; multiline instructions allowed; requires idle, unambiguous state.",
    ]),
    "/model --lane <exact provider/id> — switch only the bound lane, including during eligible work. The next inference uses the selection without interrupting the current response or replaying a prompt.",
    "Natural-language changes, lane selections and /effort do not save global defaults.",
    "Ask here to schedule a task, list jobs, check status, edit timing or instructions, pause, resume, run once or remove a job. /cron [help] lists optional shortcuts.",
    "In an allowed Discord or Slack parent channel, ask “Check OWNER/REPO for new PRs every five minutes.” Default: review and GitHub comment. Manage the schedule or change the level (review, fix, merge) there. A pending change is not confirmation or approval of a PR.",
    "/stop [head|lane-id] — pause the bound lane or reply to the original request or placement question. Ambiguous targets are not stopped. Use /stop head for the global HEAD stop, or /stop <lane-id> for one managed lane.",
    "/restart — fence intake and confirm the original-route ACK before replacing Gateway and HEAD. Busy OMP HEAD can checkpoint and interrupt work and cancel its approval cards. AGY HEAD must be idle and resumable. Restore the same session/model/effort without prompt replay. Only eligible OMP goals resume. Independent OMP lanes stay running. Uncertain effects or unresolved resources remain held; no forced kill. Acceptance is not completion; explicit stop wins.",
    `${prefix}resolve <input-id> — check a submitted HEAD request in its original conversation. Recover a verified terminal receipt or offer to interrupt only that request. For an already-uncertain input, ${prefix}resolve [input-id] closes it as cancelled without replay; name the exact one if several are held.`,
    `${prefix}resolve --lane <input-id> — close one exact uncertain input in this conversation's bound lane. Does not replay it, resume a paused lane, or bypass native readiness.`,
    `${prefix}resume — resume this conversation's bound lane only (no head resume mode).`,
    "/head omp; /head agy — switch only the HEAD engine at a verified idle boundary; lanes keep their engine. Send requests as ordinary messages, including in lane threads.",
    "Ask to split work into a new thread or use an AGY lane in your own words. /new [request] and /main also select DM topics. Use cwd: /absolute/path for an exact workspace.",
  ].join("\n");
}
