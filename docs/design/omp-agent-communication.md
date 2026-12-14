# OMP agent communication

[Architecture](../../DESIGN.md) · [Execution](execution.md) · [Messaging](messaging.md)

## Decision

Keep one managed coordination path: native OMP events and journals feed the
source-bound controller records; HEAD reviews lane progress and answers on the
original messenger route. Use the existing SDK prompt, steering, event and
session interfaces. Do not add a parallel raw IRC transport for this change.

Stock OMP already implements peer messaging, including communication between
separate OMP processes. Its source calls this IRC, but the cross-instance
transport is newline-delimited JSON over an OMP daemon tunnel, not an Internet
Relay Chat server. It can carry advisory agent messages; it cannot replace
the managed source, lane, approval and external-delivery contracts.

This review inspected installed `@oh-my-pi/pi-coding-agent@19.6.0` and the
repository at `a9637a2` on 2026-12-14. It did not send a peer message, invoke a
model, change the installed SDK, or exercise production recovery.

## Available interfaces

| Interface | Ownership and appropriate use |
| --- | --- |
| Native `write agent://<id>`, `read agent://<id>`, `wait` | OMP owns local peer delivery, native agent state and waiting. `?progress` marks an interim note, not the requested final answer. Only the main agent can broadcast to `agent://all`. |
| Native `agent://peers?json`, `agent://<pid>`, `agent://<pid>/<id>` | Discover live OMP instances and address their main agent or native child. Discovery exposes the advertised session ID/file, cwd and status. A PID address is not a durable lane identity. |
| Public `RpcClient.prompt`, `steer`, `followUp`, `steerSubagent` | Existing native session input boundary. RPC `steer_subagent` addresses that session's native child; it is not a command for an arbitrary separately hosted lane. |
| Public extension `ctx.startAgent(spec, run)` | Represents an agent run by an extension elsewhere as an OMP subagent, using native jobs, registry, transcript, messages, waiting and cancellation. Suitable for an external runtime adapter where the parent is OMP. |
| `IrcBus`, `AgentMesh`, `bindAgentMesh` source modules | Implement the preceding features. Package wildcard exports make deep imports resolvable, but the official extension guide calls deep coding-agent paths internal files. Do not introduce a direct import as a new stable application transport contract. |

The stock CLI binds the mesh for interactive and RPC sessions. The
`task.crossInstance` and `task.peerMessaging` settings both default to true in
19.6.0. Actual managed-session settings may override these defaults; source
inspection is not a readback of a running instance. SDK-created sessions do not
acquire a mesh merely because `createAgentSession` exists: the stock CLI's
startup path performs that binding.

## Delivery, recovery and authority

| Property | Observed native behavior | Consequence for Superagent |
| --- | --- | --- |
| Connection identity | The per-user daemon checks its shared token. The room takes the sender PID from the attached daemon client, and only the recipient connection can answer a forwarded delivery. | This authenticates the daemon connection, not the original messenger owner, source or approved operation. |
| Room isolation | One `GLOBAL_SCOPE` room serves every participating project. Project filtering changes listing only; PID addressing works across projects. | Project names and session titles are not lane grants. There is no per-lane allowlist in this room protocol. |
| Address lifetime | The live roster is keyed by PID and advertises session metadata. Sessions can change within a process. | Match the saved native session before treating peer information as evidence for a managed lane. Never persist a PID alone as routing authority. |
| Same-machine scope | The built-in mesh discovers processes through one local daemon. | It is not a replacement for remote-worker placement, SSH identity or AGY's own protocol. |
| Delivery receipt | `injected`, `woken`, `revived` or `failed`; a send does not await the recipient's generated answer. | Admission is not execution, verified work or messenger delivery. |
| Persistence | The daemon room has no mailbox. Its members and in-flight receipts are memory-only; an absent recipient fails immediately. The local bus has a bounded in-memory failed-delivery mailbox. Consumed IRC records enter the native transcript. | Do not use this as a durable command queue or delete the source-bound receipt ledger. A transcript record is not an external-effect receipt. |
| Reconnect | Native `AgentMesh` rejoins on daemon reconnect or tunnel loss and republishes its state. Pending sends resolve as failed when the connection closes. | SDK owns reconnect. The application must not replay an uncertain task or effect merely because the transport returned. |
| Timeout | The room waits 30 seconds for a delivery receipt; the sender link has a 40-second limit. A timeout says delivery is unconfirmed. | A timeout does not establish that the recipient did nothing. |
| Cancel and revival | Local peer delivery can use the native lifecycle to revive parked agents and reopen a killed native agent's transcript when a reviver exists. | Native kill/revival is not the managed lane's durable pause/cancel/approval contract. An unsolicited message must not release those holds. |

A separate `OMP_DAEMON_DIR` can select a different native daemon runtime, but
changing daemon placement would also change the sharing boundary for native
services. This is not a small per-lane channel option and is not part of this
change.

## Progress frequency and model cost

Native `?progress` is useful for semantics, not a free telemetry channel:

- It does not satisfy an outstanding peer question or trigger an automatic
  wake-turn reply.
- A busy recipient normally reads it at its next step boundary without a new
  interrupt. Parent-to-child delivery has a separate native steering branch.
- An idle main session can still wake and run the model for a progress note.
  OMP batches nearby idle deliveries in a one-second window; this does not make
  a stream of periodic reports free.
- Cross-instance non-progress messages have a per-peer budget of 20 messages
  per ten minutes, refreshed for recently contacted peers by user input.
  Progress notes bypass that counter.

Use meaningful native commentary, changed work evidence, blockers and completion
events to notify HEAD. Coalesce pending updates through the existing controller
path. Do not add a polling model, another reporting timer, unconditional
acknowledgements or a second replay queue. HEAD is the user-facing author;
forwarding a lane event into HEAD does not itself claim a messenger send.

## External agents through `ctx.startAgent`

The installed public extension types are:

```ts
startAgent?(
  spec: {
    name?: string;
    agent?: string;
    description?: string;
    task?: string;
    model?: string;
    onMessage?(message: Incoming): void | Promise<void>;
    onFollowUp?(message: Incoming, turn: RunContext): Promise<string>;
    recordOperatorMessages?: boolean;
  },
  run: (turn: RunContext) => Promise<string>,
): Promise<{ id: string; jobId: string; close(): Promise<void> }>;
```

`Incoming` contains `from`, `text`, and optional `operator`/`broadcast`.
`RunContext` contains `id`, `jobId`, `signal`, `isShutdown()`,
`append(messages)` and `setActivity(text)`. There is no `onCancel` hook:
the adapter consumes the abort signal and distinguishes shutdown from an
explicit cancellation. The API is optional when there is no session job manager.

A resolved run string is the native job result; rejection is failure. Mid-turn
messages use `onMessage`. With `onFollowUp`, a direct message after settlement
starts another tracked native job in the same registered agent. Broadcasts do
not start an idle turn. Without that hook, the settled agent becomes a readable
parked transcript that cannot be revived; a new registration is required.
`close()` ends the registration and drops an in-flight turn's result.

This can reduce an OMP HEAD-to-AGY-lane adapter: OMP owns its child roster,
activity, transcript projection, peer messages, `wait`, cancellation signal
and result delivery. The adapter still owns the AGY transport/session handle,
actual remote cancellation, source and workspace checks, and mapping provider
updates into `append`/`setActivity`. A successful SDK cancellation signal is
not proof that the remote runtime stopped.

The public external-agent API receives peer messages but does not provide a
message-back operation. Completed results reach the owner as job results.
AGY interim reports still need its native events forwarded through the existing
controller report path; `startAgent` alone is not a bidirectional IRC adapter.

Registration and jobs end with the OMP parent session. A surviving external
session must be reconciled and attached through its native resume interface
before registering a new projection; do not replay its kickoff to reconstruct
the row. This also means `startAgent` alone does not implement an AGY HEAD or
replace independently persistent managed-lane ownership.

## Why the remaining application records exist

Git history records distinct purposes rather than a generic SDK avoidance layer:

- `0b54273` added selected work evidence and exact wait observations. Repeated
  commentary, unchanged hashes and coordination receipts do not manufacture
  verified progress.
- `9cf6c87` removed the shared board in favor of direct lane communication and
  native journal reads.
- `138d135` made authenticated bound-topic owner instructions directly revise
  lane work. The new HEAD-only conversation policy changes that routing choice,
  while preserving original source, native session and effect identity.

Native IRC transports an agent-authored body. It does not supply the selected
evidence, original source, approval dialog identity, managed cancellation state
or confirmed messenger destination these records protect. Keep those distinctions
while reducing duplicated routing and reporting code.

## Evidence

All package paths below are under
`node_modules/@oh-my-pi/pi-coding-agent/` in the inspected worktree.

- `package.json`: version and wildcard exports.
- `src/main.ts`: `bindAgentMesh` for interactive/RPC startup.
- `src/task/settings.ts`: `cfgTaskCrossInstance`, `cfgTaskPeerMessaging`.
- `src/prompts/internal-urls/agent.md`, `src/internal-urls/agent-protocol.ts`:
  model-facing peer addresses, reads, writes and JSON roster.
- `src/irc/mesh-protocol.ts`, `src/irc/mesh-link.ts`,
  `src/daemon/modules/agents.ts`: global room, delivery, receipts and reconnect.
- `src/daemon/paths.ts`, `src/daemon/server.ts`: runtime selection and hello authentication.
- `src/irc/bus.ts`, `src/irc/irc-types.ts`, `src/session/irc-bridge.ts`,
  `src/session/agent-session.ts`, `src/registry/agent-lifecycle.ts`:
  mailbox, wake, progress, transcript, waiting and revival semantics.
- `src/extensibility/extensions/types.ts`, `src/extensibility/extensions/agent-run.ts`:
  current external-agent types and lifecycle.
- [Official extension guide](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md):
  public `ctx.startAgent` and the warning about deep internal imports.
- [Upstream PR 20818](https://github.com/can1357/oh-my-pi/pull/20818):
  external-agent motivation and merge history. Its original proposal used a
  different API; the installed types and current guide define the actual interface.

The inspected release actively implements and documents these paths. This is
not a promise that internal module filenames remain stable in future releases.
