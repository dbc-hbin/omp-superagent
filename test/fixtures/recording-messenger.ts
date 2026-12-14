import type { Approval, Inbound, Messenger, OutputRecord, Route } from "../../src/contracts";

/** Offline transport shared by native proofs; each scenario owns its extra effects. */
export abstract class RecordingMessenger {
  readonly sent: OutputRecord[] = [];
  handlers?: Parameters<Messenger["start"]>[0];
  constructor(private readonly receiptPrefix = "native") {}
  async start(handlers: NonNullable<RecordingMessenger["handlers"]>): Promise<void> { this.handlers = handlers; }
  async deliver(input: Inbound): Promise<void> {
    if (!this.handlers) throw new Error("Recording messenger has not started");
    await this.handlers.message(input);
  }
  assertRoute(route: Route): void {
    if (route.platform !== "discord" || route.accountId !== "2" || route.authorityId !== "1")
      throw new Error("Unexpected native fixture route");
  }
  async send(output: OutputRecord): Promise<string> {
    this.sent.push(structuredClone(output));
    return `${this.receiptPrefix}-receipt:${output.id}`;
  }
  async showApproval(_approval: Approval): Promise<string> { throw new Error("Unexpected native fixture approval"); }
  async dismissApproval(_approval: Approval): Promise<void> { throw new Error("Unexpected native fixture approval dismissal"); }
  async createThread(_route: Route, _title: string, _sourceMessageId?: string): Promise<Route> {
    throw new Error("The independent fixture thread already exists");
  }
  async fetchAfter(): Promise<Inbound[]> { return []; }
  async stop(): Promise<void> { this.handlers = undefined; }
}
