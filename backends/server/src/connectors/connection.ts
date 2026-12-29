import WebSocket from "ws";
import {
  decodeFrame,
  encodeFrame,
  now,
  type Frame,
  type SendAction,
} from "@agent-platform/protocol";
import { TransportError, type Transport } from "@agent-platform/core";
import type { PlatformStore } from "@agent-platform/store";

export interface ConnectorCallbacks {
  event: (connectorId: string, event: Extract<Frame, { kind: "event" }>, replay: boolean) => number;
  replayComplete: (connectorId: string) => void;
  ready: (connectorId: string) => Promise<void>;
  claim: (connectorId: string) => boolean;
}
interface Pending {
  resolve(value: { messageId: string }): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class ConnectorConnection implements Transport {
  private socket: WebSocket | undefined;
  private connectorId: string | undefined;
  private authenticated = false;
  private replaying = false;
  private stopped = true;
  private retry: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private handshake: NodeJS.Timeout | undefined;
  private lastPong = 0;
  private backoffMs = 500;
  private lastError: string | null = null;
  private maxTextLength = 4000;
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly store: PlatformStore,
    private readonly callbacks: ConnectorCallbacks,
  ) {}
  status() {
    return {
      connected: Boolean(this.connectorId && this.ready(this.connectorId)),
      connectorId: this.connectorId ?? null,
      error: this.lastError,
    };
  }
  ready(connectorId: string): boolean {
    return (
      this.authenticated &&
      !this.replaying &&
      this.connectorId === connectorId &&
      this.socket?.readyState === WebSocket.OPEN
    );
  }
  textLimit(): number {
    return this.maxTextLength;
  }
  start(): void {
    this.stopped = false;
    this.connect();
  }
  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(this.url, { maxPayload: 1024 * 1024, handshakeTimeout: 10_000 });
    this.socket = socket;
    this.handshake = setTimeout(() => socket.terminate(), 10_000);
    socket.on("message", (raw) => {
      try {
        this.handle(decodeFrame(raw.toString()));
      } catch {
        this.lastError = "连接器帧无效或事件序列不连续";
        socket.close(1008, "Invalid protocol frame");
      }
    });
    socket.on("error", () => {
      this.lastError = "连接器连接失败，请检查地址和服务状态";
    });
    socket.on("close", () => {
      this.authenticated = false;
      this.replaying = false;
      clearTimeout(this.handshake);
      clearInterval(this.heartbeat);
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error("Connection lost; action outcome unknown"));
      }
      this.pending.clear();
      if (!this.stopped) {
        this.retry = setTimeout(() => this.connect(), this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      }
    });
  }
  private sendFrame(frame: Frame): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error("Connector not connected");
    this.socket.send(encodeFrame(frame));
  }
  private handle(frame: Frame): void {
    if (frame.kind === "hello") {
      if (
        this.authenticated ||
        (this.connectorId && this.connectorId !== frame.payload.connectorId)
      )
        throw new Error("Connector identity changed");
      this.connectorId = frame.payload.connectorId;
      this.maxTextLength = frame.payload.capabilities.maxTextLength;
      this.sendFrame({ v: 1, kind: "auth", ts: now(), payload: { token: this.token } });
      return;
    }
    if (frame.kind === "ready" && this.connectorId && !this.authenticated) {
      if (!this.callbacks.claim(this.connectorId)) {
        this.lastError = "连接器 ID 重复";
        this.socket?.close(1008, "Duplicate connector ID");
        return;
      }
      this.authenticated = true;
      this.replaying = true;
      clearTimeout(this.handshake);
      this.handshake = setTimeout(() => this.socket?.terminate(), 60_000);
      this.sendFrame({
        v: 1,
        kind: "resume",
        ts: now(),
        payload: { fromSeq: this.store.archive.ack(this.connectorId) },
      });
      // Connectors handle application frames in order: this pong follows the resume batch.
      this.sendFrame({ v: 1, kind: "ping", ts: now(), payload: {} });
      return;
    }
    if (!this.authenticated || !this.connectorId) throw new Error("Frame before authentication");
    if (frame.kind === "pong") {
      this.lastPong = Date.now();
      if (!this.replaying) return;
      this.callbacks.replayComplete(this.connectorId);
      this.replaying = false;
      this.lastError = null;
      this.backoffMs = 500;
      clearTimeout(this.handshake);
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastPong > 45_000) this.socket?.terminate();
        else this.sendFrame({ v: 1, kind: "ping", ts: now(), payload: {} });
      }, 15_000);
      void this.callbacks.ready(this.connectorId).catch(() => {
        this.lastError = "投递队列处理失败";
      });
      return;
    }
    if (frame.kind === "event") {
      const seq = this.callbacks.event(this.connectorId, frame, this.replaying);
      this.sendFrame({ v: 1, kind: "ack", ts: now(), payload: { seq } });
    } else if (frame.kind === "result") {
      const call = this.pending.get(frame.id);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(frame.id);
      if (frame.payload.ok && frame.payload.data) call.resolve(frame.payload.data);
      else
        call.reject(
          new TransportError(
            "rejected",
            `Connector rejected action: ${frame.payload.error?.code ?? "unknown"}`,
          ),
        );
    } else if (frame.kind === "ping") {
      this.sendFrame({ v: 1, kind: "pong", ts: now(), payload: {} });
    } else if (frame.kind === "error") {
      this.lastError = "连接器报告协议错误";
      this.socket?.close(1008, "Connector reported error");
    }
  }
  async send(connectorId: string, action: SendAction): Promise<{ messageId: string }> {
    if (!this.ready(connectorId)) throw new TransportError("not_sent", "Connector unavailable");
    // Avoid silently truncating output; segmentation will be a separate delivery feature.
    const length = action.payload.segments.reduce(
      (sum, item) => sum + (item.type === "text" ? item.text.length : 0),
      0,
    );
    if (length > this.maxTextLength)
      throw new TransportError("rejected", "Reply exceeds connector text limit; not sent");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(action.id);
        reject(new Error("Action timed out; outcome unknown"));
      }, 15_000);
      this.pending.set(action.id, { resolve, reject, timer });
      try {
        this.sendFrame(action);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(action.id);
        reject(error);
      }
    });
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    clearTimeout(this.handshake);
    clearInterval(this.heartbeat);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("Connector shutting down"));
    }
    this.pending.clear();
    this.authenticated = false;
    this.socket?.terminate();
  }
}
