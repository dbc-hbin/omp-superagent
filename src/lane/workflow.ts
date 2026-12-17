import { SUPERKIT_WORKFLOWS, WORKFLOW_NAMES, type Inbound, type InputRecord, type WorkflowActivation, type WorkflowChoice, type WorkflowName } from "../contracts";

// Public commands and leading delimiters match omp-superkit v0.6.3.
// Skill paths and persisted native keys are deliberately not public selectors.
const canonical = new RegExp(String.raw`^(${WORKFLOW_NAMES.filter(name => name !== "jevify").join("|")})\b(?![-_.]?[A-Za-z0-9])(?=[\s:.,!?]|$)`, "i");
const identifierTail = /^(?:[-_][A-Za-z0-9]|\.[A-Za-z0-9]|[-_.]?[A-Za-z0-9]*[/\\])/;
const leadingUri = /^\s*\/?[a-z][a-z0-9+.-]*:\/\//i;
const nativeWords = new RegExp(String.raw`(?<![\p{L}\p{N}_./\\-])(?<!::)(?:${[...new Set(SUPERKIT_WORKFLOWS.map(([, word]) => word)), "jevify"].join("|")})(?![\p{L}\p{N}_/\\-])(?!\.[\p{L}\p{N}_-])(?!\()`, "u");

/** Parse the spelling of an invocation; only admission may choose it. */
function invocation(text: string): { name: WorkflowName; length: number } | null {
  // Unlike SUPER commands, native jevify is lowercase prose, never a slash command.
  const native = /^\s*jevify(?=$|[\s:.,!?])/.exec(text);
  if (native && !identifierTail.test(text.slice(native[0].length))) return { name: "jevify", length: native[0].length };
  const prefix = /^\s*\/?/.exec(text)![0].length;
  const leading = text.slice(prefix);
  const primary = canonical.exec(leading);
  return primary && !identifierTail.test(leading.slice(primary[0].length))
    ? { name: primary[0].toLowerCase() as WorkflowName, length: prefix + primary[0].length } : null;
}

function leadingInvocation(text: string) {
  const match = invocation(text);
  // Upstream masks URLs before reading its selectors. Do not
  // accidentally admit one just because a real command may use a colon.
  return match && (match.name === "jevify" || !leadingUri.test(text)) ? match : null;
}

export function leadingWorkflow(text: string): WorkflowName | null {
  return leadingInvocation(text)?.name ?? null;
}

/** Placement and formatting views may not supply an otherwise absent written selector. */
export function ownerWorkflowRequest(input: Inbound, task: string, unverifiedSlackPlacementTask = false): {
  readonly name: WorkflowName | null;
  readonly projection?: { readonly text: string; readonly selectorChanged: boolean };
} {
  if (input.route.platform === "slack" && !input.pickerSelection
    && (unverifiedSlackPlacementTask || input.routingText !== undefined && input.routingText !== input.text)) {
    const exposed = leadingInvocation(task);
    // Do not pass a newly leading selector to OMP's native matcher either.
    return exposed ? { name: null, projection: { text: task.slice(exposed.length), selectorChanged: true } } : { name: null };
  }
  if (input.route.platform !== "telegram" || input.pickerSelection || input.routingText === input.text)
    return { name: leadingWorkflow(task) };

  // Remove only the wrapper parsed from the genuine request. Parsing a new
  // /new or cwd header exposed by redaction could also expose a selector.
  const written = leadingInvocation(task);
  const prefix = input.text.slice(0, input.text.length - task.length);
  const view = input.routingText ?? "";
  const aligned = view.startsWith(prefix);
  const body = aligned ? view.slice(prefix.length) : view;
  const visible = leadingInvocation(body);
  const selector = task.slice(0, written?.length ?? 0);
  const exact = aligned && written && visible && visible.name === written.name
    && body.slice(0, visible.length) === selector;
  if (exact) {
    // The adapter attests the first slash token, but prose (or a selector
    // after a wrapper) can be ambiguous if redaction exposed a repeated word.
    // CR/LF survive redaction, so only the rest of the same line can stand in for it.
    const directSlash = !prefix && input.telegramProtectedCommand === false && /^\/\S+$/u.test(selector.trimStart());
    const finalWord = /\S+$/u.exec(selector)?.[0];
    const sameLine = /^[^\r\n]*/u.exec(task.slice(selector.length))?.[0];
    if (directSlash || !finalWord || !sameLine?.includes(finalWord)) {
      return { name: written.name, projection: { text: body, selectorChanged: false } };
    }
  }
  return {
    name: null,
    // In particular, a revealed jevify must not reach the native prose matcher.
    projection: { text: visible ? body.slice(visible.length) : body, selectorChanged: Boolean(written || visible) },
  };
}

export function workflowChoice(value: WorkflowChoice | undefined): WorkflowChoice | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || !WORKFLOW_NAMES.includes(value.name)
    || typeof value.reason !== "string" || !value.reason.trim()
    || Object.keys(value).some(key => key !== "name" && key !== "reason")) {
    throw new Error("workflow requires a supported name and a nonempty reason");
  }
  return { name: value.name, reason: value.reason };
}

type WorkflowSource = Pick<InputRecord, "id" | "workflow">;

function admittedUserWorkflow(source: WorkflowSource): WorkflowName | null {
  const workflow = source.workflow;
  return workflow?.provenance === "user" && workflow.sourceId === source.id ? workflow.name : null;
}

/** Head selection is typed authority; use the original admission, not today's parser. */
export function headWorkflow(source: WorkflowSource, choice: WorkflowChoice | undefined): WorkflowActivation | null {
  const selected = workflowChoice(choice);
  if (!selected) return null;
  const user = admittedUserWorkflow(source);
  if (user && user !== selected.name)
    throw new Error("Head workflow conflicts with the original user's workflow invocation");
  return { ...selected, sourceId: source.id, provenance: "head" };
}

/** Native matchers must not treat routing/brief/report prose as user keywords. */
export function workflowContext(envelope: string): string {
  let longest = 2;
  for (const match of envelope.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}superagent-runtime-context\n${envelope}\n${fence}`;
}

/** Keep user native keywords (including quoted/negative ones) byte-for-byte. */
export function workflowPrompt(activation: WorkflowActivation, source: WorkflowSource & { text: string }, envelope: string,
  { worker = false }: { worker?: boolean } = {}): string {
  // A pending handoff can predate the current vocabulary. An ordinary task
  // heading is not a user's selector or a reason to suppress a native default.
  const leading = admittedUserWorkflow(source) === activation.name ? invocation(source.text) : null;
  const selected = leading?.name === activation.name ? leading : null;
  const invocationText = selected ? source.text.slice(0, selected.length) : "";
  const argumentsText = source.text.slice(invocationText.length);
  const explicitDelimiter = selected ? /^\S/.exec(argumentsText)?.[0] ?? "" : "";
  const keyword = SUPERKIT_WORKFLOWS.find(([command]) => command === activation.name)?.[1];
  // Apply only the native bridge's default. A raw user mention, even quoted or
  // negated, suppresses that default and is left for OMP's native prose matcher.
  // Check before adding context, whose metadata must not change this decision.
  const nativeDefault = keyword && !explicitDelimiter && !nativeWords.test(argumentsText) ? ` ${keyword}` : "";
  // A worker takes ordinary prose, not native slash-command dispatch.
  const prefix = worker ? invocationText.replace(/^(\s*)\//, "$1") : invocationText;
  const request = selected
    ? `${prefix}${nativeDefault}${argumentsText}`
    : `${activation.name}${nativeDefault}\n\n${source.text}`;
  return `${request}\n\n${workflowContext(envelope)}`;
}

export function advertisedManagedCommand(value: unknown, name: string, managed: unknown): boolean {
  if (!value || typeof value !== "object" || !("commands" in value) || !Array.isArray(value.commands)) return false;
  if (!Array.isArray(managed) || !managed.includes(name)) return false;
  return value.commands.some(command => command && typeof command === "object"
    && command.name === name && command.source === "extension");
}

export function advertisedWorkflow(value: unknown, name: WorkflowName, managed?: unknown): boolean {
  return name !== "jevify" && advertisedManagedCommand(value, name, managed);
}
