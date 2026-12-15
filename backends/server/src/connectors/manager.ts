import { TransportError, type Transport } from "@agent-platform/core";
import type { SendAction } from "@agent-platform/protocol";
import type { PlatformStore } from "@agent-platform/store";
import type { ConnectorEndpoint, ServerConfig } from "../config.js";
import { ConnectorConnection, type ConnectorCallbacks } from "./connection.js";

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

  constructor(
    config: ServerConfig,
    store: PlatformStore,
    callbacks: Omit<ConnectorCallbacks, "claim">,
  ) {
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
    return this.entries.map(({ name, connection }) => ({ name, ...this.statusOf(connection) }));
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
    return this.byId.get(id)?.connection.ready(id) ?? false;
  }

  async send(id: string, action: SendAction): Promise<{ messageId: string }> {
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
