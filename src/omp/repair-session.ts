import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";

// This private pipe carries owner prompts and approvals; native AgentSession owns
// execution, terminal outcome, and persistence. Rust retains process custody.
async function serve(
  { session, setToolUIContext }: Pick<CreateAgentSessionResult, "session" | "setToolUIContext">,
  input: ReadableStream<Uint8Array>,
): Promise<void> {
  const [rpc, { RpcOutputWriter }, { RpcFrameEncoder }, { readRpcInputFrames },
    { initializeExtensions }, { createNoOpUIContext }, { isSessionSettled },
    { collectPendingToolCalls }, { isRecord }] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode"),
    import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output"),
    import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame"),
    import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input"),
    import("@oh-my-pi/pi-coding-agent/modes/runtime-init"),
    import("@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context"),
    import("@oh-my-pi/pi-coding-agent/session/session-settle"),
    import("@oh-my-pi/pi-coding-agent/session/exit-diagnostics"),
    import("@oh-my-pi/pi-utils/type-guards"),
  ]);
  const closed = new AbortController();
  const pending = new rpc.RpcPendingExtensionRequests();
  const writer = new RpcOutputWriter(process.stdout, error => closed.abort(error), { closeStallMs: 2_000 });
  const encoder = new RpcFrameEncoder();
  encoder.setProtocolVersion(2);
  const output = (frame: object) => writer.write(encoder.encodeFrames(frame));
  let active: Promise<void> | undefined;
  let closing = false;
  const stop = () => closed.abort(new Error("Repair session stopped"));
  const unsupported = async (): Promise<never> => {
    output({ type: "repair_error", reason: "unsupported_ui" });
    stop();
    throw new Error("Unsupported repair dialog");
  };
  const ui = {
    ...createNoOpUIContext(() => false),
    select: (title: string, options: Parameters<typeof rpc.requestRpcSelect>[3],
      dialog?: Parameters<typeof rpc.requestRpcSelect>[4]) => rpc.requestRpcSelect(pending, output, title, options, dialog),
    confirm: unsupported, input: unsupported, editor: unsupported, custom: unsupported,
  };
  const prompt = async (id: string, message: string): Promise<void> => {
    const previous = session.getLastAssistantMessage();
    let repairActionId: string | undefined;
    const unsubscribe = session.subscribe(event => {
      if (event.type === "tool_execution_end" && event.toolName === "repair_apply" && !event.isError
        && isRecord(event.result.details) && typeof event.result.details.repairActionId === "string")
        repairActionId = event.result.details.repairActionId;
    });
    try {
      const invoked = await session.prompt(message, { throwOnDrop: true });
      await session.waitForRunEnd();
      await session.sessionManager.flush();
      const terminal = session.getLastAssistantMessage();
      const completed = invoked && !session.isDisposed && isSessionSettled(session)
        && collectPendingToolCalls(session.sessionManager.getBranch()).length === 0
        && terminal !== previous;
      if (!closing) output({ type: "repair_result", id, completed, message: completed ? terminal : undefined, repairActionId });
    } catch {
      if (!closing) output({ type: "repair_result", id, completed: false });
    } finally { unsubscribe(); }
  };
  try {
    setToolUIContext(ui, true);
    await initializeExtensions(session, { mode: "rpc", uiContext: ui,
      reportSendError: stop, reportRuntimeError: stop, onShutdown: stop });
    await session.modelRegistry.awaitBackgroundRefresh();
    await session.sessionManager.flush();
    await readRpcInputFrames(input.pipeThrough(new TransformStream(), { signal: closed.signal }), frame => {
      if (!isRecord(frame) || typeof frame.id !== "string") throw new Error("Invalid repair input");
      if (frame.type === "get_state") {
        output({ type: "response", command: "get_state", id: frame.id, success: true, data: {
          sessionId: session.sessionId, sessionFile: session.sessionManager.getSessionFile(),
          messageCount: session.messages.length, isSettled: isSessionSettled(session),
          dumpTools: session.agent.state.tools.map(tool => ({ name: tool.name })),
          model: session.model, configuredThinkingLevel: session.configuredThinkingLevel(),
          availableModels: session.getAvailableModels(), systemPrompt: session.systemPrompt.join("\n"),
        } });
      } else if (frame.type === "prompt" && typeof frame.message === "string" && !active && pending.size === 0) {
        active = prompt(frame.id, frame.message).finally(() => { active = undefined; });
      } else if (frame.type === "extension_ui_response" && (typeof frame.value === "string" || frame.cancelled === true)) {
        pending.get(frame.id)?.resolve(frame.cancelled === true
          ? { type: "extension_ui_response", id: frame.id, cancelled: true }
          : { type: "extension_ui_response", id: frame.id, value: frame.value as string });
      } else throw new Error("Unexpected repair input");
    }, message => { throw new Error(message); }, 64 * 1024);
  } finally {
    closing = true;
    pending.rejectAll("Repair owner disconnected");
    try { await session.dispose(); await active; }
    finally { await writer.close(); }
  }
}

// Set the selected profile before any SDK module can apply dotenv or cache dirs.
const { extractProfileFlags } = await import("@oh-my-pi/pi-coding-agent/cli/profile-bootstrap");
const bootstrap = extractProfileFlags(process.argv.slice(2));
const { setProfile, resolveProfileEnv } = await import("@oh-my-pi/pi-utils/dirs");
setProfile(bootstrap.profile ?? resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE));
const { claimRpcInput } = await import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input");
const input = claimRpcInput();
const { parseArgs } = await import("@oh-my-pi/pi-coding-agent/cli/args");
const { runRootCommand } = await import("@oh-my-pi/pi-coding-agent/main");
const args = parseArgs(bootstrap.argv);
if (args.mode !== "acp") throw new Error("Repair requires the native session factory");
await runRootCommand(args, bootstrap.argv, {
  runAcpMode: async createSession => {
    await serve(await createSession(process.cwd(), { interactivePrompts: true }), input);
    process.exit(0);
  },
});
