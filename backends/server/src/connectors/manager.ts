import { TransportError, type Transport } from "@agent-platform/core";
import { now, type MessageEvent, type Segment, type SendAction } from "@agent-platform/protocol";
import type { PlatformStore } from "@agent-platform/store";
import type { ConnectorEndpoint, ServerConfig } from "../config.js";
import { ConnectorConnection, type ConnectorCallbacks } from "./connection.js";

export const BUILTIN_MOCK_CONNECTOR_ID = "mock-builtin";

export interface BuiltinMockMessageInput {
  conversationId: string;
  userId: string;
  nickname: string;
  text: string;
  mentionBot: boolean;
  media?: Segment[] | undefined;
  quoteMessageId?: string | undefined;
}

export function connectorHttpUrl(endpoint: ConnectorEndpoint): URL {
  const url = new URL(endpoint.url);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.search = "";
  url.hash = "";
  return url;
}

export class ConnectorManager implements Transport {
  private readonly byId = new Map<
    string,
    ConnectorEndpoint & { connection: ConnectorConnection }
  >();
  private readonly primary;
  private readonly entries;
  private readonly builtinMockEnabled: boolean;
  private readonly callbacks: Omit<ConnectorCallbacks, "claim">;

  constructor(
    config: ServerConfig,
    private readonly store: PlatformStore,
    callbacks: Omit<ConnectorCallbacks, "claim">,
  ) {
    this.callbacks = callbacks;
    this.builtinMockEnabled = Boolean(config.builtinMock);
    const connect = (name: string, endpoint: ConnectorEndpoint) => {
      const connection = new ConnectorConnection(endpoint.url, endpoint.token, store, {
        ...callbacks,
        claim: (id) => {
          const owner = this.byId.get(id);
          if (owner && owner.connection !== connection) return false;
          this.byId.set(id, entry);
          return true;
        },
      });
      const entry = { ...endpoint, name, connection };
      return entry;
    };
    this.primary = connect("默认连接器", {
      url: config.connectorUrl,
      token: config.connectorToken,
    });
    this.entries = [
      this.primary,
      ...Object.entries(config.connectorEndpoints ?? {}).map(([name, endpoint]) =>
        connect(name, endpoint),
      ),
    ];
  }

  status() {
    return this.statusOf(this.primary.connection);
  }

  statuses() {
    const external = this.entries.map(({ name, connection }) => ({
      name,
      ...this.statusOf(connection),
    }));
    if (!this.builtinMockEnabled) return external;
    return [
      ...external,
      {
        name: "本地 Mock",
        connected: true,
        connectorId: BUILTIN_MOCK_CONNECTOR_ID,
        error: null,
      },
    ];
  }

  hasBuiltinMock(): boolean {
    return this.builtinMockEnabled;
  }

  async simulateBuiltinMock(
    input: BuiltinMockMessageInput,
  ): Promise<{ seq: number; messageId: string }> {
    if (!this.builtinMockEnabled)
      throw new TransportError("not_sent", "Builtin mock connector disabled");
    const seq = this.store.archive.ack(BUILTIN_MOCK_CONNECTOR_ID) + 1;
    const messageId = crypto.randomUUID();
    const sentAt = now();
    const segments: Segment[] = [
      ...(input.quoteMessageId
        ? [{ type: "quote" as const, messageId: input.quoteMessageId }]
        : []),
      ...(input.mentionBot
        ? [
            {
              type: "mention" as const,
              user: { platform: "mock", userId: "bot", nickname: "Agent" },
            },
          ]
        : []),
      { type: "text", text: input.text },
      ...(input.media ?? []),
    ];
    const event: MessageEvent = {
      v: 1,
      kind: "event",
      seq,
      ts: sentAt,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId,
          conversation: {
            platform: "mock",
            conversationId: input.conversationId,
            kind: "group",
            name: input.conversationId,
          },
          sender: {
            platform: "mock",
            userId: input.userId,
            nickname: input.nickname,
          },
          segments,
          sentAt,
        },
      },
    };
    await this.callbacks.event(BUILTIN_MOCK_CONNECTOR_ID, event, false);
    return { seq, messageId };
  }

  private statusOf(connection: ConnectorConnection) {
    const status = connection.status();
    const claimed =
      status.connectorId && this.byId.get(status.connectorId)?.connection === connection;
    return { ...status, connectorId: claimed ? status.connectorId : null };
  }

  endpoint(id?: string) {
    return id === undefined ? this.primary : this.byId.get(id);
  }

  ready(id: string): boolean {
    if (this.builtinMockEnabled && id === BUILTIN_MOCK_CONNECTOR_ID) return true;
    return this.byId.get(id)?.connection.ready(id) ?? false;
  }

  maxTextLengthFor(id: string): number | undefined {
    if (this.builtinMockEnabled && id === BUILTIN_MOCK_CONNECTOR_ID) return 20_000;
    return this.byId.get(id)?.connection.textLimit();
  }

  async send(id: string, action: SendAction): Promise<{ messageId: string }> {
    if (this.builtinMockEnabled && id === BUILTIN_MOCK_CONNECTOR_ID) {
      const seq = this.store.archive.ack(BUILTIN_MOCK_CONNECTOR_ID) + 1;
      const messageId = crypto.randomUUID();
      const sentAt = now();
      const event: MessageEvent = {
        v: 1,
        kind: "event",
        seq,
        ts: sentAt,
        payload: {
          type: "message.created",
          self: true,
          message: {
            messageId,
            conversation: action.payload.conversation,
            sender: { platform: "mock", userId: "bot", nickname: "Agent" },
            segments: action.payload.segments,
            sentAt,
          },
        },
      };
      await this.callbacks.event(BUILTIN_MOCK_CONNECTOR_ID, event, false);
      return { messageId };
    }
    const endpoint = this.byId.get(id);
    if (!endpoint) throw new TransportError("not_sent", "Connector unavailable");
    return endpoint.connection.send(id, action);
  }

  start(): void {
    for (const { connection } of this.entries) connection.start();
  }

  stop(): void {
    for (const { connection } of this.entries) connection.stop();
  }
}
