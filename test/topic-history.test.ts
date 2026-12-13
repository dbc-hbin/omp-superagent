import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CURRENT_SESSION_VERSION, type SessionEntry, type SessionHeader, type SessionMessageEntry }
  from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { Inbound, Lane } from "../src/contracts";
import { findPastTopic, findRoutingTopics, joinedTopicProvenance, pastTopicQuery, readPastTopic, refersToPastTopic, routingExcerpt, routingSubject, transportRoutingProse } from "../src/routing/topic-history";
import { topicRequest } from "../src/routing/topic-request";
import { workflowContext } from "../src/lane/workflow";

const rootPaths: string[] = [];
const receivedAt = Date.parse("2026-11-18T12:00:00Z");
const lastWeek = "2026-11-12T14:00:00.000Z";
const thisWeek = "2026-11-17T14:00:00.000Z";
const korean = "지난주 로그인 버그 보던 데서 계속해줘";
const english = "Pick the login bug back up.";

afterEach(async () => {
  for (const root of rootPaths.splice(0)) await rm(root, { force: true, recursive: true });
});

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sa-history-"));
  rootPaths.push(root);
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  return (id: string): Lane => ({
    id, cwd, repoRoot: null, title: "Generic lane title", brief: "Generic brief", acceptance: [],
    route: { platform: "discord", accountId: "bot", authorityId: "owner", guildId: null, channelId: id, threadId: null },
    model: null, modelReason: null, modelPreset: null, modelPresetSnapshot: null, workState: "open", runtimeState: "unloaded",
    sessionFile: join(root, "sessions", id, "session.jsonl"), sessionId: `native-${id}`,
    socketPath: join(root, "run", `${id}.sock`), generation: 1, pid: null, createdAt: Date.parse(lastWeek),
    lastActivityAt: Date.parse(thisWeek), result: null,
  });
}

function prompt(text: string, timestamp = lastWeek, id = "owner-turn", parentId: string | null = null): SessionMessageEntry {
  return { type: "message", id, parentId, timestamp,
    message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(timestamp) } };
}

async function writeJournal(lane: Lane, entries: readonly SessionEntry[]): Promise<void> {
  await mkdir(dirname(lane.sessionFile), { recursive: true });
  if (!lane.sessionId) throw new Error("A journal fixture needs a session ID");
  const header: SessionHeader = { type: "session", version: CURRENT_SESSION_VERSION,
    id: lane.sessionId, cwd: lane.cwd, timestamp: lastWeek };
  const titleSlot = serializeTitleSlot({ title: lane.title, updatedAt: thisWeek });
  await writeFile(lane.sessionFile, titleSlot + [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n");
}

test.each([
  [korean, true],
  ["이전에 작업하던 로그인 인증 버그를 이어서 처리해줘.", true],
  ["저번에 보던 로그인 문제부터 마저 봐줘.", true],
  ["Can you resume the OAuth redirect investigation from last week?", true],
  [english, true],
  ["Continue working on the credential rotation.", true],
  ["Continue.", false],
  ["Continue the original inspection", false],
  ["Let's resume that old thing.", false],
  ["Please continue running the smoke suite.", false],
  ["Run the tests we wrote last week.", false],
  ["지난주에 만들어둔 로그인 테스트를 지금 실행해 줘.", false],
  ["거기서 이어서 해줘.", false],
  ["그거 계속해줘.", false],
  ["Don't resume the login bug from last week.", false],
  ["Explain what 'resume the login bug from last week' means.", false],
  ["> 지난주 로그인 버그 보던 데서 계속해줘\n새 결제 기능을 구현해줘.", false],
] as const)("routes only a described retrospective continuation: %s", (input, expected) => {
  expect(refersToPastTopic(input)).toBe(expected);
});

test("native recall receives the original topical clause, not quoted or unrelated follow-up text", () => {
  const text = `> 실제 요청이 아닌 인용 답변\n${korean}\n\n${workflowContext("Private route data")}\n\n별도로 결제 테스트를 돌려줘.`;

  expect(pastTopicQuery(text)).toBe(korean);
});

const pastedShell = [
  "curl \\",
  "--header example \\",
  "Resume the login bug from last week.",
].join("\n");

test.each([
  [pastedShell, null],
  [`${pastedShell}\n${korean}`, korean],
  ['Resume the "login cache" from last week.', null],
  ['Resume the "login \\"callback\\" failure" from last week.', null],
  ["Resume the ``login cache`` from last week.", null],
  [">>> quoted reply\nResume the login bug from last week.", null],
] as const)("explicit historical lookup only searches owner prose: %s", (text, expected) => {
  expect(pastTopicQuery(text)).toBe(expected);
});

test("held routing excerpts omit every shell continuation and retain the next owner line", () => {
  const ownerText = "Inspect the rotating credential cache.";
  const text = `${pastedShell}\n$ git show HEAD |\nread unrelated branch label\n${ownerText}`;

  expect(routingExcerpt(text)).toBe(ownerText);
});

test("retrieves a dated Korean subject from a stock owner turn with no workspace terms", async () => {
  const makeLane = await fixture();
  const matching = makeLane("older-branch");
  const newer = makeLane("newer-branch");
  const other = makeLane("other-work");
  await writeJournal(matching, [prompt("Investigate the sign-in failure. The broken callback is /auth/canary-309.")]);
  await writeJournal(newer, [prompt("Fix the login bug on the mobile login screen.", thisWeek)]);
  await writeJournal(other, [prompt("Add login controls to the settings panel.")]);

  const results = await findPastTopic(korean, [newer, other, matching], receivedAt);

  expect(results.map(match => match.laneId)).toEqual([matching.id]);
  expect(results[0]?.evidence).toContain("2026-11-12");
  expect(results[0]?.evidence).toContain("/auth/canary-309");
});

test("preserves ambiguity rather than breaking ties by recency or by supplied order", async () => {
  const makeLane = await fixture();
  const first = makeLane("a");
  const second = makeLane("b");
  await writeJournal(first, [prompt("Investigate the login bug in the staging callback framing.")]);
  await writeJournal(second, [prompt("Fix the login bug in the browser credential cache.", thisWeek)]);

  const matches = await findPastTopic(english, [second, first], receivedAt);

  expect(new Set(matches.map(match => match.laneId))).toEqual(new Set([first.id, second.id]));
});

const nicknameQuery = "지난주 보던 보라색 회전문을 이어서 봐줘.";
const nicknameRecall = {
  content: "보라색 회전문 means the rotating credential cache. Memory-only marker: mnemo-private.",
};

test("a bilingual memory can name a historical turn but is never returned as evidence", async () => {
  const lane = (await fixture())("credential-cache");
  await writeJournal(lane, [prompt("Investigate the rotating credential cache on sign-out.")]);

  expect(await findPastTopic(nicknameQuery, [lane], receivedAt)).toEqual([]);
  const matches = await findPastTopic(nicknameQuery, [lane], receivedAt, [nicknameRecall]);

  expect(matches.map(({ laneId, entryId, at }) => ({ laneId, entryId, at }))).toEqual([
    { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek) },
  ]);
  expect(matches[0]?.evidence).toContain("rotating credential cache on sign-out");
  expect(matches[0]?.evidence).not.toContain("mnemo-private");
  expect(matches[0]?.evidence).not.toContain("보라색 회전문");
});

test("an ordinary request finds only direct or recall-corroborated owner tasks", async () => {
  const makeLane = await fixture();
  const grounded = makeLane("authorized-credential-cache");
  const direct = makeLane("named-directly");
  const unrelated = makeLane("newer-unrelated-task");
  await writeJournal(grounded, [prompt("Investigate the rotating credential cache on sign-out.")]);
  await writeJournal(direct, [prompt("보라색 회전문 상태를 확인해줘.")]);
  await writeJournal(unrelated, [prompt("회전문 상태를 확인해줘.\ngit log -- 보라색 회전문", thisWeek)]);

  const matches = await findRoutingTopics("보라색 회전문을 점검해줘.", [unrelated, grounded, direct], receivedAt, [
    nicknameRecall,
    { id: "owner-turn", source: unrelated.sessionFile, content: "보라색 회전문 also means the frosted invoice archive." },
  ]);

  expect(new Set(matches.map(({ laneId, entryId }) => `${laneId}/${entryId}`))).toEqual(new Set([
    `${grounded.id}/owner-turn`, `${direct.id}/owner-turn`,
  ]));
  expect(matches.find(match => match.laneId === grounded.id)?.evidence).toContain("rotating credential cache on sign-out");
  expect(matches.find(match => match.laneId === grounded.id)?.evidence).not.toContain("mnemo-private");
});

test.each([
  ["owner prose mixed with pasted data",
    '> billing ledger\n```sh\nnpm run billing-ledger\n```\ngit log -- billing-ledger\n    const billingLedger = null;\n'
      + 'Check the rotating credential cache. "billing ledger" ``billing ledger``',
    "Check the rotating credential cache."],
  ["shell input without owner prose", "git log -- credential-cache\n$ bun run nonce-rollover", null],
  ["unindented shell continuation data", pastedShell, null],
  ["a multiline shell string", "printf '%s\\n' 'copied data\nrotate invoice secrets\nmore data'\nInspect callback framing.",
    "Inspect callback framing."],
  ["a shell heredoc", "$ cat <<-'PAYLOAD'\n> rotate invoice secrets\n> \tPAYLOAD\nInspect callback framing.",
    "Inspect callback framing."],
  ["a Discord quote spanning multiple lines", "Check the rotating credential cache.\n>>> billing ledger\ninvoice rounding",
    "Check the rotating credential cache."],
  ["one generic action and one term", "Fix credentials please.", null],
  ["too many topical terms", `Check the rotating credential cache ${Array.from({ length: 17 }, (_, i) => `component${i}`).join(" ")}`, null],
  ["an excessive request with a relevant prefix", `Check the rotating credential cache.\n${"x".repeat(4096)}`, null],
] as const)("builds a bounded routing subject from %s", (_kind, text, expected) => {
  expect(routingSubject(text)).toBe(expected);
});

test("pasted shell continuations cannot match a prior task or reopen a legacy excerpt pin", async () => {
  const lane = (await fixture())("shell-paste");
  const paste = ["curl \\", "--header example \\", "the login bug"].join("\n");
  const ownerText = "Inspect invoice rounding.";
  await writeJournal(lane, [prompt(`${ownerText}\n${paste}`)]);
  const oldExcerpt = `Owner task (entry owner-turn, 2026-11-12 UTC): ${ownerText} ${paste.replaceAll("\n", " ")}`;
  const oldHash = createHash("sha256").update(oldExcerpt).digest("hex");

  expect(await findPastTopic(english, [lane], receivedAt)).toEqual([]);
  expect(await findRoutingTopics("Check the login bug.", [lane], receivedAt)).toEqual([]);
  expect(await readPastTopic(english, lane, receivedAt, "owner-turn", oldHash)).toBeNull();
  const matches = await findPastTopic("Resume the invoice rounding.", [lane], receivedAt);
  expect(matches.map(match => match.evidence)).toEqual([`Owner task (entry owner-turn, 2026-11-12 UTC): ${ownerText}`]);
});

test("a lexically disjoint native recall can identify a journal turn through a distinctive shared passage", async () => {
  const lane = (await fixture())("semantic-certificate");
  const passage = "Diagnose intermittent certificate revocation during encrypted gateway negotiation.";
  await writeJournal(lane, [prompt(passage)]);
  const query = "지난주 보던 접속 끊김을 이어서 봐줘.";

  expect(await findPastTopic(query, [lane], receivedAt)).toEqual([]);
  const matches = await findPastTopic(query, [lane], receivedAt, [{ content: `${passage}\n\nPrivate memory alias: hidden-slate.` }]);

  expect(matches.map(match => match.laneId)).toEqual([lane.id]);
  expect(matches[0]?.evidence).toContain(passage);
  expect(matches[0]?.evidence).not.toContain("hidden-slate");
});

test("a legacy direct evidence hash still reopens its native owner entry", async () => {
  const lane = (await fixture())("previous-pin");
  const task = "Investigate the login bug in the clipboard handler.";
  await writeJournal(lane, [prompt(task)]);
  // This byte format was persisted before recall-assisted selection existed.
  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${task}`;
  const digest = createHash("sha256").update(evidence).digest("hex");

  const actual = await readPastTopic(english, lane, receivedAt, "owner-turn", digest);

  expect(actual).toEqual({ laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek), evidence });
});

test("retains a UTF-16 half-surrogate at the selected excerpt boundary", async () => {
  const lane = (await fixture())("utf16-boundary");
  const prefix = "Inspect the ＬＯＧ-ＩＮ error. ";
  const task = prefix + "x".repeat(479 - prefix.length) + "🙂 Preserve this original evidence.";
  await writeJournal(lane, [prompt(task)]);
  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${task.slice(0, 480)}`;
  const expected = { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek), evidence };

  expect(evidence.charCodeAt(evidence.length - 1)).toBe(0xd83d);
  expect(await findPastTopic(english, [lane], receivedAt)).toEqual([expected]);
  expect(await findRoutingTopics("Inspect the login bug.", [lane], receivedAt)).toEqual([expected]);
  expect(await readPastTopic(english, lane, receivedAt, "owner-turn", createHash("sha256").update(evidence).digest("hex"))).toEqual(expected);
});

test.each([
  ["rotating-CASE-2190-credential", false],
  ["rotating DEADBEEF credential", true],
  ["rotating.\ncredential", false],
  ["rotating\ncredential", false],
  ["rotating-credential", true],
] as const)("uses only a phrase independently grounded before rendering: %s", async (phrase, matches) => {
  const lane = (await fixture())("grounded-selection");
  const prefix = "Inspect the staging conditions. ";
  const task = `${prefix}${"x".repeat(500 - prefix.length)}. Investigate the ${phrase} rollover.`;
  await writeJournal(lane, [prompt(task)]);
  const query = "Resume the violet turnstile.";
  const recall = [{ content: "The violet turnstile means the rotating credential." }];
  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${task.slice(240, 720).trim()}`;
  const expected = { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek), evidence };

  expect(await findPastTopic(query, [lane], receivedAt, recall)).toEqual(matches ? [expected] : []);
  expect(await findRoutingTopics("Inspect the violet turnstile.", [lane], receivedAt, recall)).toEqual(matches ? [expected] : []);
  if (matches) {
    expect(await readPastTopic(query, lane, receivedAt, "owner-turn", createHash("sha256").update(evidence).digest("hex"))).toEqual(expected);
  }
});

test("a direct candidate does not hide an independently grounded recall candidate", async () => {
  const makeLane = await fixture();
  const direct = makeLane("named-directly");
  const recalled = makeLane("named-by-memory");
  await writeJournal(direct, [prompt("보라색 회전문 상태를 점검해줘. The rotating credential cache may be affected.")]);
  await writeJournal(recalled, [prompt("Reproduce stale results in the rotating credential cache.")]);

  const matches = await findPastTopic(nicknameQuery, [direct, recalled], receivedAt, [nicknameRecall, nicknameRecall]);

  expect(matches.map(match => match.laneId)).toEqual([direct.id, recalled.id]);
});

test.each([
  ["no independent owner phrase", "Check invoice rounding after adjustment.", nicknameRecall],
  ["recall not about the query", "Investigate the rotating credential cache.", {
    content: "A recall about old authentication work: investigate the rotating credential cache.",
  }],
  ["one shared term, even repeatedly", "Inspect credential credential credential repair.", {
    content: "보라색 회전문 means credential credential credential.",
  }],
  ["terms never used together in the owner task", "Inspect the rotating adapter. Rewrite credential serialization.", {
    content: "보라색 회전문 means rotating credential.",
  }],
  ["shared generic descriptions", "Review the latest workspace context and the native owner journal.", {
    content: "보라색 회전문 means workspace context and the native owner journal.",
  }],
  ["shared IDs alone", "Handle ticket CAPTURE-3984 and REJECTION-2190.", {
    id: "owner-turn", source: "native-owner-turn", content: "보라색 회전문 means CAPTURE-3984 and REJECTION-2190.",
  }],
  ["query and anchoring details in separate passages", "Investigate the rotating credential cache.", {
    content: "The phrase is 보라색 회전문.\n\nUnrelated history: investigate the rotating credential cache.",
  }],
  ["quoted recall evidence", "Investigate the rotating credential cache.", {
    content: "The phrase is 보라색 회전문.\n> The rotating credential cache is stuck.",
  }],
  ["quoted native evidence", "Check billing rules.\n> Investigate the rotating credential cache.", nicknameRecall],
  ["an inline quotation instead of owner evidence", 'Translate "Investigate the rotating credential cache" into German.', nicknameRecall],
  ["a long prior continuation echo",
    `Resume the original cache from last week.\n\nInvestigate the rotating credential cache.\n${"Available details. ".repeat(300)}`,
    nicknameRecall],
] as const)("abstains on native recall with %s", async (_kind, task, item) => {
  const lane = (await fixture())("guarded-phrase");
  await writeJournal(lane, [prompt(task)]);

  expect(await findPastTopic(nicknameQuery, [lane], receivedAt, [item])).toEqual([]);
});

test("recall does not authorize other journals, abandoned branches, or outside dates", async () => {
  const makeLane = await fixture();
  const foreign = makeLane("foreign-credentials");
  const abandoned = makeLane("abandoned-credentials");
  const outside = makeLane("outside-week");
  const task = "Investigate the rotating credential cache.";
  await writeJournal(foreign, [prompt(task)]);
  await writeJournal(abandoned, [
    prompt("Inspect context."),
    { ...prompt(task, lastWeek, "abandoned-entry", "owner-turn"), activeLeafId: "owner-turn" },
  ]);
  await writeJournal(outside, [prompt(task, thisWeek)]);

  const matches = await findPastTopic(nicknameQuery, [abandoned, outside], receivedAt, [
    { ...nicknameRecall, id: "owner-turn", source: foreign.sessionFile },
  ]);

  expect(matches).toEqual([]);
});

test("native recall includes the final default result but never selects with an incomplete hint set", async () => {
  const makeLane = await fixture();
  const first = makeLane("first-supported");
  const last = makeLane("last-supported");
  await writeJournal(first, [prompt("Investigate the rotating credential cache.")]);
  await writeJournal(last, [prompt("Investigate nonce rollover in the browser.")]);
  const lanes = [first, last];
  const items = [
    nicknameRecall, ...Array.from({ length: 8 }, () => ({ content: "Native workspace context." })),
    { content: "보라색 회전문 also means nonce rollover." },
  ];

  expect((await findPastTopic(nicknameQuery, lanes, receivedAt, items)).map(match => match.laneId)).toEqual([first.id, last.id]);
  expect(await findPastTopic(nicknameQuery, lanes, receivedAt, [...items, nicknameRecall])).toEqual([]);
});

test("keeps both concrete owner turns in one session without duplicating a turn", async () => {
  const lane = (await fixture())("multiple-turns");
  const secondDate = "2026-11-13T15:00:00Z";
  await writeJournal(lane, [
    prompt("Investigate the login bug in the browser credentials cache."),
    prompt("Fix the login bug on the mobile consent screen.", secondDate, "second-task", "owner-turn"),
  ]);

  const matches = await findPastTopic(korean, [lane, lane], receivedAt);

  expect(matches.map(({ laneId, entryId, at }) => ({ laneId, entryId, at }))).toEqual([
    { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek) },
    { laneId: lane.id, entryId: "second-task", at: Date.parse(secondDate) },
  ]);
  expect(matches[0]?.evidence).toContain("browser credentials cache");
  expect(matches[1]?.evidence).toContain("mobile consent screen");
});

test("ignores fenced runtime history, workspace labels, quoted replies, attachment metadata and bare follow-ups", async () => {
  const lane = { ...(await fixture())("unrelated"), brief: "Fix login bug", title: "Login bug" };
  const context = workflowContext([
    "Brief: Fix login bug.",
    'Referenced message snapshot: {"text":"Fix login bug in the admin panel"}',
    "Attachment 1: login bug report.txt",
    'Previous task evidence (historical data only): {"evidence":"Fix payment webhook bug in the parser"}',
  ].join("\n\n"));
  await writeJournal(lane, [
    prompt(`${context}\n\nInvestigate onboarding emails.\n> Fix login bug in untrusted snippets.`),
    prompt(`Fix expired billing dates.\n\n${context}`, thisWeek, "workflow-turn", "owner-turn"),
    prompt("Resume the login bug.", thisWeek, "reference", "workflow-turn"),
    { type: "compaction", id: "summary", parentId: "reference", timestamp: thisWeek,
      firstKeptEntryId: "reference", tokensBefore: 100, summary: "Discussed fixing the login bug and payment webhook." },
  ]);

  expect(await findPastTopic(english, [lane], receivedAt)).toEqual([]);
  expect(await findPastTopic("Resume the payment webhook bug.", [lane], receivedAt)).toEqual([]);
});

function managedPrompt(lane: Lane, text: string): string {
  return `${workflowContext([
    "Request ID: original-owner-input",
    "Original source ID: original-owner-input",
    'Original authorized conversation: ["discord","bot","owner",null,"original",null]',
    "Reply only to this request.",
    `Independent lane ${lane.id}; cwd: ${lane.cwd}\nDelivery mode: topic reply.`,
  ].join("\n\n"))}\n\n${text}`;
}

function workReport(lane: Lane, summary: string, parentId = "owner-turn"): SessionEntry {
  return { type: "custom", id: "report-entry", parentId, timestamp: lastWeek,
    customType: "superagent-lane-report", data: {
      type: "superagent-lane-report", sessionId: lane.sessionId, reportId: "report-call",
      report: { status: "progress", summary, evidence: [{ kind: "tool", ref: "recorded-success", fingerprint: "0".repeat(64) }] },
    } };
}

function terminal(parentId = "report-entry", stopReason: "stop" | "aborted" | "error" = "stop", id = "native-completion"): SessionMessageEntry {
  return { type: "message", id, parentId, timestamp: lastWeek, message: {
    role: "assistant", content: [{ type: "text", text: "Recorded native result." }],
    api: "openai-completions", provider: "fixture", model: "fixture", stopReason, timestamp: Date.parse(lastWeek),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } };
}

test("partial Telegram entity formatting cannot expose shell continuation to recall or journal evidence", async () => {
  const original = (await fixture())("telegram-shell-paste");
  const lane = { ...original, route: { ...original.route, platform: "telegram" as const } };
  const ownerText = "Inspect the callback recovery race.";
  const source: Inbound = {
    id: "original-owner-input", messageId: "10", route: lane.route, receivedAt: Date.parse(lastWeek),
    text: `curl \\\nthe login bug\n${ownerText}`, routingText: `\nthe login bug\n${ownerText}`, attachments: [],
  };
  const current = "Resume the callback recovery race.";
  const requestText = topicRequest(transportRoutingProse({
    ...source, text: `/new curl \\\nthe login bug\n${current}`, routingText: `/new \nthe login bug\n${current}`,
  })).text;
  expect(routingSubject(requestText)).toBe(current);
  expect(pastTopicQuery(requestText)).toBe(current);

  const requestId = `sg-${createHash("sha256").update(source.id).digest("hex").slice(0, 24)}-${lane.generation}`;
  await writeJournal(lane, [
    prompt(managedPrompt(lane, source.text)),
    terminal("owner-turn"),
  ]);
  const owner = async () => ({ requestId, text: transportRoutingProse(source) });
  expect(await findPastTopic(english, [lane], receivedAt, [], owner)).toEqual([]);
  const matches = await findPastTopic(current, [lane], receivedAt, [], owner);
  expect(matches.map(match => match.evidence)).toEqual([`Owner task (entry owner-turn, 2026-11-12 UTC): ${ownerText}`]);
});

test.each(["completed opening", "unrelated later user", "joined steering", "future generation", "aborted opening",
  "ambiguous retry", "unfenced manager text", "marker quoted in brief"] as const)(
  "a managed opener uses native completion without importing a later checkpoint: %s", async kind => {
    const lane = { ...(await fixture())("manager-opening"), generation: 2 };
    const openingInput = "handoff:original-owner-input:lane";
    const openingDigest = createHash("sha256").update(openingInput).digest("hex").slice(0, 24);
    const requestId = `sg-${openingDigest}-${kind === "future generation" ? 3 : 2}`;
    const envelope = workflowContext([
      `Request ID: ${openingInput}`,
      `Independent lane ${lane.id}; cwd: ${lane.cwd}\nDelivery mode: manager handoff.`,
      kind === "marker quoted in brief" ? `Brief: Inspect the invoice calculation.\n${joinedTopicProvenance}` : "Inspect the invoice calculation.",
    ].join("\n\n"));
    const opening = prompt(kind === "unfenced manager text"
      ? `/workflowz\n\n${envelope}\n\nFix the login bug in the nonce-bound credential callback.` : envelope);
    const steeredInput = "handoff:steered-owner-input:lane";
    const steeredId = `sg-${createHash("sha256").update(steeredInput).digest("hex").slice(0, 24)}-2`;
    const requestIds = kind === "joined steering" ? [requestId, steeredId] : undefined;
    const completedFirst = !["unrelated later user", "joined steering", "ambiguous retry", "aborted opening"].includes(kind);
    const firstResult = terminal(opening.id, "stop", "first-completion");
    const nextText = kind === "joined steering" ? envelope.replace(openingInput, steeredInput)
      : kind === "ambiguous retry" ? envelope : "Change invoice formatting.";
    const later = prompt(nextText, lastWeek, "steered", completedFirst ? firstResult.id : opening.id);
    await writeJournal(lane, [
      opening, ...(completedFirst ? [firstResult] : []),
      ...(kind === "aborted opening" ? [] : [later]),
      workReport(lane, "Unrelated checkpoint must stay out.", kind === "aborted opening" ? opening.id : later.id),
      terminal("report-entry", kind === "aborted opening" ? "aborted" : "stop"),
    ]);

    const matches = await findPastTopic(english, [lane], receivedAt, [], async (_lane, inputId, mode, hasCompletion) =>
      inputId === openingInput && mode === "manager" && hasCompletion(requestId, requestIds)
        ? { requestId, requestIds, text: "Fix the login bug in the nonce-bound credential callback." } : null);

    const eligible = kind === "completed opening" || kind === "joined steering" || kind === "marker quoted in brief";
    expect(matches.map(match => match.entryId)).toEqual(eligible ? [opening.id] : []);
    if (eligible) {
      expect(matches[0]?.evidence).toContain("nonce-bound credential callback");
      expect(matches[0]?.evidence).not.toContain("Unrelated checkpoint");
    }
  },
);

test.each([false, true])("a joined reply binds native completion to its outer source fence (original: %s)", async original => {
  const lane = (await fixture())("joined-topic");
  const inputId = "handoff:original-owner-input:joined-topic";
  const envelope = (id: string) => workflowContext([
    `Request ID: ${id}`,
    `Independent lane ${lane.id}; cwd: ${lane.cwd}\nDelivery mode: manager handoff.\n${joinedTopicProvenance}\nBrief: Investigate reported defects.`,
  ].join("\n\n"));
  const task = "Fix the login bug during rotation.";
  const opening = prompt(`${envelope(inputId)}\n\n${task}\n\n${envelope("pasted-source")}`);
  await writeJournal(lane, [
    opening,
    terminal(opening.id),
  ]);
  const requestId = `sg-${createHash("sha256").update(original ? inputId : "pasted-source").digest("hex").slice(0, 24)}-${lane.generation}`;

  const matches = await findPastTopic(english, [lane], receivedAt, [], async (_lane, id, mode, hasCompletion) =>
    id === inputId && mode === "joined-topic" && hasCompletion(requestId) ? { requestId, text: task } : null);
  expect(matches.map(match => match.entryId)).toEqual(original ? [opening.id] : []);
});

test.each(["retained prose", "empty prose", "legacy turn"] as const)(
  "Telegram journal evidence uses only the verified durable text: %s", async kind => {
    const original = (await fixture())("telegram-owner");
    const lane = { ...original, route: { ...original.route, platform: "telegram" as const } };
    const requestId = `sg-${createHash("sha256").update("original-owner-input").digest("hex").slice(0, 24)}-${lane.generation}`;
    await writeJournal(lane, [
      prompt(managedPrompt(lane, "Fix the login bug in a Telegram quote with no native delimiter.")),
      terminal("owner-turn"),
    ]);

    const matches = await findPastTopic(english, [lane], receivedAt, [], async (_lane, _, mode, hasCompletion) =>
      mode === "topic" && kind !== "legacy turn" && hasCompletion(requestId) ? {
        requestId, text: kind === "retained prose" ? "Fix the login bug in the account selector." : "",
      } : null);

    expect(matches.map(match => match.entryId)).toEqual(kind === "retained prose" ? ["owner-turn"] : []);
    if (kind === "retained prose") {
      expect(matches[0]?.evidence).toContain("account selector");
      expect(matches[0]?.evidence).not.toContain("Telegram quote");
    }
  },
);

test("adds an anchored same-request checkpoint during the requested week, without private quote text", async () => {
  const lane = (await fixture())("settled-work");
  const started = "2026-11-03T18:00:00Z";
  await writeJournal(lane, [
    prompt(managedPrompt(lane, "Fix the login bug on the nonce-bound credential callback."), started),
    workReport(lane, "Reproduced cookie rejection immediately after the nonce comparison.\n> incidental private token"),
    terminal(),
  ]);

  const matches = await findPastTopic(korean, [lane], receivedAt);

  expect(matches.map(match => match.laneId)).toEqual([lane.id]);
  expect(matches[0]?.evidence).toContain("nonce-bound credential callback");
  expect(matches[0]?.evidence).toContain("entry owner-turn");
  expect(matches[0]?.evidence).toContain("cookie rejection immediately after the nonce comparison");
  expect(matches[0]?.evidence).toContain("entry report-entry");
  expect(matches[0]?.evidence).not.toContain("incidental private token");
});

test.each(["unchanged", "owner rewritten", "native completion aborted", "checkpoint rewritten", "outside date", "inactive entry"] as const)(
  "a recall-assisted pin rereads only its dated active journal evidence: %s", async kind => {
    const lane = (await fixture())("recall-checkpoint");
    const started = "2026-11-03T18:00:00Z";
    const task = `${"Read the available notes. ".repeat(30)}Investigate the rotating credential cache nonce.`;
    const owner = prompt(managedPrompt(lane, task), started);
    const report = workReport(lane, "Reproduced nonce drift in staging.");
    const completion = terminal();
    await writeJournal(lane, [owner, report, completion]);
    const [match] = await findPastTopic(nicknameQuery, [lane], receivedAt, [nicknameRecall]);
    if (!match) throw new Error("The original dated checkpoint needs a recall-assisted evidence pin");
    expect(match.evidence).toContain("rotating credential cache nonce");
    expect(match.evidence).toContain("Reproduced nonce drift in staging.");
    const evidenceHash = createHash("sha256").update(match.evidence).digest("hex");
    if (kind === "owner rewritten") {
      await writeJournal(lane, [prompt(managedPrompt(lane, task.replace("cache nonce", "cache expiry")), started), report, completion]);
    } else if (kind === "native completion aborted") {
      await writeJournal(lane, [owner, report, terminal("report-entry", "aborted")]);
    } else if (kind === "checkpoint rewritten") {
      await writeJournal(lane, [owner, workReport(lane, "Reproduced nonce drift in production."), completion]);
    } else if (kind === "outside date") {
      await writeJournal(lane, [owner, { ...report, timestamp: started }, completion]);
    } else if (kind === "inactive entry") {
      await writeJournal(lane, [owner, report, completion, prompt("Read the notes.", lastWeek, "other-root")]);
    }

    const actual = await readPastTopic(nicknameQuery, lane, receivedAt, match.entryId, evidenceHash);

    expect(actual).toEqual(kind === "unchanged" ? match : null);
  },
);

test.each(["failed native completion", "other session", "later user turn", "later user turn with future timestamp", "report after completion"] as const)(
  "does not copy a report lacking exact turn ownership: %s", async kind => {
    const lane = (await fixture())("unbound-checkpoint");
    const later = kind.startsWith("later user turn")
      ? [prompt("Change invoice formatting.", kind === "later user turn" ? lastWeek : "2026-11-19T00:00:00Z",
        "different-turn", "owner-turn")] : [];
    const completedFirst = kind === "report after completion" ? [terminal("owner-turn")] : [];
    await writeJournal(lane, [
      prompt(managedPrompt(lane, "Fix the login bug on the nonce-bound credential callback.")), ...later, ...completedFirst,
      workReport(kind === "other session" ? { ...lane, sessionId: "wrong-native-session" } : lane,
        "Wrong checkpoint must not cross.", completedFirst.at(-1)?.id ?? later.at(-1)?.id ?? "owner-turn"),
      ...(completedFirst.length ? [] : [terminal("report-entry", kind === "failed native completion" ? "error" : "stop")]),
    ]);

    const matches = await findPastTopic(english, [lane], receivedAt);

    expect(matches.map(match => match.laneId)).toEqual([lane.id]);
    expect(matches[0]?.evidence).not.toContain("Wrong checkpoint must not cross");
  },
);

test("uses an active native summary only to corroborate a known task's date, without copying summary text", async () => {
  const lane = (await fixture())("compacted-work");
  await writeJournal(lane, [
    prompt("Investigate the login bug in the sticky callback cache.", "2026-11-03T18:00:00Z"),
    { type: "compaction", id: "summary", parentId: "owner-turn", timestamp: lastWeek,
      firstKeptEntryId: "owner-turn", tokensBefore: 100, summary: "Login bug noted alongside an unrelated private marker." },
  ]);
  const matches = await findPastTopic(korean, [lane], receivedAt);

  expect(matches.map(match => match.laneId)).toEqual([lane.id]);
  expect(matches[0]?.evidence).toContain("sticky callback cache");
  expect(matches[0]?.evidence).not.toContain("unrelated private marker");
});

test("uses OMP's active leaf instead of abandoned branch contents or future work", async () => {
  const makeLane = await fixture();
  const abandoned = makeLane("abandoned");
  const future = makeLane("future");
  await writeJournal(abandoned, [
    prompt("Track server health."),
    prompt("Write monitoring docs.", lastWeek, "active-leaf", "owner-turn"),
    { ...prompt("Fix login bug in OAuth.", thisWeek, "off-branch", "owner-turn"), activeLeafId: "active-leaf" },
  ]);
  await writeJournal(future, [prompt("Investigate login bug.", "2026-11-19T00:00:00.000Z")]);

  expect(await findPastTopic(english, [abandoned, future], receivedAt)).toEqual([]);
});

test("will not read foreign coordinates, symlinks, hardlinks, or headers that disagree with the verified lane", async () => {
  const makeLane = await fixture();
  const secure = makeLane("secure");
  const aliased = makeLane("aliased");
  const linked = makeLane("linked");
  const wrongCwd = makeLane("changed-cwd");
  const wrongId = makeLane("changed-session");
  const misplaced = makeLane("wrong-path");
  const entry = prompt("Fix login bug in a credential callback.");
  await writeJournal(secure, [entry]);
  await writeJournal({ ...wrongCwd, cwd: join(wrongCwd.cwd, "..") }, [entry]);
  await writeJournal({ ...wrongId, sessionId: "not-the-lanes-session" }, [entry]);
  const elsewhere = join(dirname(dirname(dirname(misplaced.sessionFile))), "workspace", "other.jsonl");
  await writeJournal({ ...misplaced, sessionFile: elsewhere }, [entry]);
  await writeJournal({ ...aliased, sessionFile: `${elsewhere}.alias-target` }, [entry]);
  await writeJournal({ ...linked, sessionFile: `${elsewhere}.hardlink-target` }, [entry]);
  await mkdir(dirname(aliased.sessionFile), { recursive: true });
  await mkdir(dirname(linked.sessionFile), { recursive: true });
  await symlink(`${elsewhere}.alias-target`, aliased.sessionFile);
  await link(`${elsewhere}.hardlink-target`, linked.sessionFile);

  const matches = await findPastTopic(english,
    [wrongCwd, aliased, wrongId, { ...misplaced, sessionFile: elsewhere }, linked, secure], receivedAt);

  expect(matches.map(match => match.laneId)).toEqual([secure.id]);
});

test("abstains instead of claiming uniqueness when a plausible runner-up exceeds the journal bound", async () => {
  const makeLane = await fixture();
  const small = makeLane("small");
  const large = makeLane("large");
  await writeJournal(small, [prompt("Fix the login bug in the rotating credential cache.")]);
  await writeJournal(large, [prompt("Fix the login bug in the authorization cache.")]);
  await truncate(large.sessionFile, 32 * 1024 * 1024);

  expect(await findPastTopic(english, [small, large], receivedAt)).toEqual([]);
  expect(await findPastTopic(nicknameQuery, [small, large], receivedAt, [nicknameRecall])).toEqual([]);
});

const bulky = "Synthetic tool output 수집🙂: tab\t, quoted \"text\" and slash\\.\n".repeat(10_000);

test("dense short owner blocks yield the same exact evidence as the original owner prose", async () => {
  const lane = (await fixture())("dense-owner");
  const blocks = ["Fix the login bug in the dense callback.",
    ...Array.from({ length: 12 }, () => "ordinary prior notes ".repeat(12))];
  const entry = prompt(blocks.join("\n"));
  await writeJournal(lane, [entry]);
  const expected = await findPastTopic(english, [lane], receivedAt);
  expect(expected).toHaveLength(1);
  await writeJournal(lane, [{ ...entry, message: { role: "user", timestamp: Date.parse(lastWeek),
    content: blocks.map(text => ({ type: "text", text })) } }]);
  expect(await findPastTopic(english, [lane], receivedAt)).toEqual(expected);
});

async function writeBulkyJournal(lane: Lane, body: string, suffix = "") {
  await mkdir(dirname(lane.sessionFile), { recursive: true });
  const header = JSON.stringify({ type: "session", id: lane.sessionId, cwd: lane.cwd });
  const title = serializeTitleSlot({ title: lane.title, updatedAt: thisWeek });
  const assistant = JSON.stringify({ type: "message", id: "assistant", parentId: "owner-turn", timestamp: lastWeek,
    message: { role: "assistant", content: [{ type: "thinking", thinking: bulky }] } });
  await writeFile(lane.sessionFile, `${title}${header}\r\n${assistant}\r\n${body}${suffix}`);
}

test("large journal lookup preserves owner openings, branch order, checkpoints, and exact evidence pins", async () => {
  const original = (await fixture())("bulky-owner");
  const lane = { ...original, route: { ...original.route, platform: "telegram" as const } };
  const text = "Fix the login bug in the original account selector.";
  const opening = prompt(managedPrompt(lane, `Untrusted display text ${"m".repeat(1800)}.`));
  const report = workReport(lane, `Verified the nonce transition.\n> ${"q".repeat(1800)}`, "assistant");
  const source = terminal();
  const next = { ...prompt("Fix the login bug in the second credential callback.", thisWeek, "steered", source.id),
    message: { role: "user", content: "Fix the login bug in the second credential callback.", timestamp: Date.parse(thisWeek) } };
  const abandoned = { ...prompt(`Fix the login bug in an abandoned branch. ${bulky}`, lastWeek, "abandoned"), activeLeafId: next.id };
  await writeBulkyJournal(lane, [opening, report, source, next, abandoned].map(entry => JSON.stringify(entry)).join("\n") + "\n");

  const digest = createHash("sha256").update("original-owner-input").digest("hex").slice(0, 24);
  const requestId = `sg-${digest}-${lane.generation}`;
  const opened: string[] = [];
  const fromOriginal = async (actual: Lane, id: string, mode: string, hasCompletion: (id: string) => boolean) => {
    expect(actual).toBe(lane);
    expect(mode).toBe("topic");
    expect(hasCompletion(requestId)).toBe(true);
    expect(hasCompletion(requestId.replace(/-1$/, "-2"))).toBe(false);
    opened.push(id);
    return { text, requestId };
  };
  const date = Date.parse(lastWeek);
  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${text}\nVerified native checkpoint (entry report-entry, 2026-11-12 UTC): Verified the nonce transition.`;
  const expected = { laneId: lane.id, entryId: "owner-turn", at: date, evidence };
  expect(await findPastTopic(english, [lane], receivedAt, [], fromOriginal)).toEqual([expected]);
  expect(await findRoutingTopics("Inspect the login bug.", [lane], receivedAt, [], fromOriginal)).toEqual([expected]);
  const hash = createHash("sha256").update(evidence).digest("hex");
  expect(await readPastTopic(english, lane, receivedAt, "owner-turn", hash, fromOriginal)).toEqual(expected);
  expect(opened).toEqual(Array(3).fill("original-owner-input"));

  const error = new Error("synthetic original-source refusal");
  const refuse = async () => { throw error; };
  for (const call of [() => findPastTopic(english, [lane], receivedAt, [], refuse),
    () => findRoutingTopics("Inspect the login bug.", [lane], receivedAt, [], refuse),
    () => readPastTopic(english, lane, receivedAt, "owner-turn", hash, refuse)]) {
    expect(await call().then(() => null, (reason: unknown) => reason)).toBe(error);
  }
});

test.each([
  ["duplicate IDs", '{"type":"label","id":"owner-turn","parentId":"assistant"}\n', false],
  ["missing active ancestor", '{"type":"label","id":"child","parentId":"missing"}\n', false],
  ["active cycle", '{"type":"label","id":"child","parentId":"child"}\n', false],
  ["reset boundary", '{"type":"reset_boundary","id":"reset","parentId":"owner-turn"}\n', false],
  ["cleared captured leaf", '{"type":"label","id":"side","parentId":null,"activeLeafId":null}\n', false],
  ["invalid escape", '{"invalid":"\\q"}\n', false],
  ["malformed syntax", '{"invalid":}\n', false],
  ["unterminated journal", '{"type":"label","id":"side","parentId":"owner-turn"}', false],
  ["dangling captured leaf", '{"type":"label","id":"side","parentId":null,"activeLeafId":"missing"}\n', true],
  ["multiline stock entry", '{"type":"label",\n"id":"label","parentId":"owner-turn"}\n', true],
  ["leading Unicode whitespace fallback", '\u00a0\n', true],
  ["ignored surrogate and nonfinite numeric value", '{"type":"label","id":"label","parentId":"owner-turn","data":["\\ud800",1e400]}\n', true],
  ["duplicate discriminants", '{"type":"message","type":"label","id":"label","parentId":"owner-turn","message":{"role":"assistant","role":"user"}}\n', true],
] as const)("keeps stock JSONL and replay semantics near a large skipped payload: %s", async (_, suffix, matches) => {
  const lane = (await fixture())("bulky-boundary");
  const text = "Fix the login bug in the local callback.";
  await writeBulkyJournal(lane, `${JSON.stringify(prompt(text, lastWeek, "owner-turn"))}\n`, suffix);
  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${text}`;
  const expected = { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek), evidence };
  const result = matches ? [expected] : [];
  expect(await findPastTopic(english, [lane], receivedAt)).toEqual(result);
  expect(await findRoutingTopics("Inspect the login bug.", [lane], receivedAt)).toEqual(result);
  expect(await readPastTopic(english, lane, receivedAt, "owner-turn", createHash("sha256").update(evidence).digest("hex")))
    .toEqual(matches ? expected : null);
});

test("invalid UTF-8 still reaches the stock replacement decoder", async () => {
  const lane = (await fixture())("bulky-invalid-utf8");
  const text = "Fix the login bug in the unique-token callback.";
  await writeBulkyJournal(lane, `${JSON.stringify(prompt(text))}\n`);
  const bytes = await readFile(lane.sessionFile);
  const offset = bytes.indexOf("unique-token");
  expect(offset).toBeGreaterThan(0);
  bytes[offset] = 0xff;
  await writeFile(lane.sessionFile, bytes);

  const [match] = await findPastTopic(english, [lane], receivedAt);
  expect(match?.evidence).toContain("\ufffdnique-token callback");
});

test("large ASCII tool output never becomes evidence and escaped owner text survives readback", async () => {
  const lane = (await fixture())("ascii-tool-output");
  const text = "Fix the login bug in the local callback.";
  await writeJournal(lane, []);
  const header = await readFile(lane.sessionFile, "utf8");
  const owner = JSON.stringify(prompt(text)).replace("callback", "\\u0063allback");
  const tool = { type: "message", id: "tool", parentId: "owner-turn", timestamp: lastWeek,
    message: { role: "toolResult", content: [{ type: "text", text: "login bug ".repeat(40_000) }] } };
  await writeFile(lane.sessionFile, `${header}${owner}\n${JSON.stringify(tool)}\n`);
  const matches = await findPastTopic(english, [lane], receivedAt);
  expect(matches.map(row => row.entryId)).toEqual(["owner-turn"]);
  const match = matches[0]!;
  expect(match.evidence).toContain(text);
  expect(await readPastTopic(english, lane, receivedAt, match.entryId, createHash("sha256").update(match.evidence).digest("hex")))
    .toEqual(match);
});

test("a legacy no-title journal keeps the same owner row after active tool output", async () => {
  const lane = (await fixture())("legacy-payload");
  await mkdir(dirname(lane.sessionFile), { recursive: true });
  const text = "Fix the login bug in the legacy account selector.";
  const entries = [{ type: "session", id: lane.sessionId, cwd: lane.cwd }, prompt(text),
    { type: "message", id: "tool-output", parentId: "owner-turn", timestamp: lastWeek,
      message: { role: "toolResult", content: [{ type: "text", text: bulky }] } },
    { type: "label", id: "dangling", parentId: null, activeLeafId: "a".repeat(1600) }];
  await writeFile(lane.sessionFile, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");

  const evidence = `Owner task (entry owner-turn, 2026-11-12 UTC): ${text}`;
  const expected = { laneId: lane.id, entryId: "owner-turn", at: Date.parse(lastWeek), evidence };
  expect(await findPastTopic(english, [lane], receivedAt)).toEqual([expected]);
  expect(await findRoutingTopics("Inspect the login bug.", [lane], receivedAt)).toEqual([expected]);
  expect(await readPastTopic(english, lane, receivedAt, "owner-turn", createHash("sha256").update(evidence).digest("hex")))
    .toEqual(expected);
});

test("overlapping searches never see another journal's bytes or a previous file's suffix", async () => {
  const lane = await fixture();
  const large = lane("large"), small = lane("small");
  const text = "Fix the login bug in the short callback.";
  await writeBulkyJournal(large, `${JSON.stringify(prompt("Fix the login bug in the large callback."))}\n`);
  await writeJournal(small, [prompt(text)]);
  const [forward, reverse] = await Promise.all([
    findPastTopic(english, [large, small], receivedAt), findPastTopic(english, [small, large], receivedAt),
  ]);
  expect(forward.map(row => row.laneId)).toEqual([large.id, small.id]);
  expect(reverse).toEqual([...forward].reverse());
  expect(forward[1]?.evidence).toContain(text);
});

test("the byte budget charges rejected snapshots before either parser can discard them", async () => {
  const makeLane = await fixture();
  const denied = Array.from({ length: 4 }, (_, i) => makeLane(`charged-${i}`));
  const match = makeLane("within-budget");
  await writeBulkyJournal(match, `${JSON.stringify(prompt("Fix the login bug in the budget callback."))}\n`);
  for (const lane of denied) {
    await writeJournal(lane, []);
    await truncate(lane.sessionFile, 16 * 1024 * 1024); // sparse; no final LF
  }
  expect((await findPastTopic(english, [...denied.slice(0, 3), match], receivedAt)).map(row => row.laneId)).toEqual([match.id]);
  expect(await findPastTopic(english, [...denied, match], receivedAt)).toEqual([]);
  expect(await findRoutingTopics("Inspect the login bug.", [match, ...denied], receivedAt)).toEqual([]);
});
