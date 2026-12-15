import { now, type SendAction } from "@agent-platform/protocol";
import type { DeliveryRecord, PlatformStore, RunRecord } from "@agent-platform/store";

export interface Transport {
  ready(connectorId: string): boolean;
  send(connectorId: string, action: SendAction): Promise<{ messageId: string }>;
}
export class TransportError extends Error {
  constructor(
    readonly outcome: "not_sent" | "rejected" | "unknown",
    message: string,
  ) {
    super(message);
  }
}

export class DeliveryQueue {
  private readonly sending = new Map<string, Promise<void>>();
  constructor(
    private readonly store: PlatformStore,
    private readonly transport: Transport,
  ) {}

  async flush(connectorId: string): Promise<void> {
    const existing = this.sending.get(connectorId);
    if (existing) {
      await existing;
      return this.flush(connectorId);
    }
    const task = this.drain(connectorId).finally(() => this.sending.delete(connectorId));
    this.sending.set(connectorId, task);
    await task;
  }
  async idle(): Promise<void> {
    await Promise.all(this.sending.values());
  }
  isIdle(): boolean {
    return this.sending.size === 0;
  }
  private async drain(connectorId: string): Promise<void> {
    while (this.transport.ready(connectorId)) {
      const delivery = this.store.deliveries
        .list()
        .find((d) => d.connectorId === connectorId && d.state === "pending");
      if (!delivery) return;
      delivery.state = "sending";
      this.store.deliveries.save(delivery);
      try {
        const result = await this.transport.send(connectorId, delivery.action);
        delivery.state = "sent";
        delivery.messageId = result.messageId;
        delete delivery.error;
      } catch (error) {
        delivery.state =
          error instanceof TransportError && error.outcome === "not_sent"
            ? "pending"
            : error instanceof TransportError && error.outcome === "rejected"
              ? "failed"
              : "unknown";
        delivery.error = String(error);
      }
      this.store.deliveries.save(delivery);
      if (delivery.state === "pending") return;
      this.finishRun(delivery);
    }
  }
  private finishRun(delivery: DeliveryRecord): void {
    const run = this.store.runs.get(delivery.runId);
    if (!run) return;
    if (delivery.error) run.error = delivery.error;
    run.trace.push({
      stage: "delivery",
      at: now(),
      detail: `${delivery.state}: ${delivery.messageId ?? delivery.error ?? ""}`,
    });
    const stillActive = this.store.deliveries
      .list()
      .some((d) => d.runId === run.id && (d.state === "pending" || d.state === "sending"));
    if (delivery.state !== "sent") {
      run.state = "failed";
    } else if (run.output !== undefined && !stillActive) {
      run.state = "done";
    }
    this.store.runs.save(run);
  }
  recover(): void {
    for (const delivery of this.store.deliveries.list()) {
      if (delivery.state === "sending") {
        delivery.state = "unknown";
        delivery.error = "进程中断，远端发送结果未知；不能盲目补发";
        this.store.deliveries.save(delivery);
        this.finishRun(delivery);
      }
    }
  }
  hasPending(run: RunRecord): boolean {
    return this.store.deliveries.list().some((d) => d.runId === run.id && d.state === "pending");
  }
}
