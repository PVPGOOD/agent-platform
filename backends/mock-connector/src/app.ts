import Fastify from "fastify";
import { WebSocketServer, WebSocket } from "ws";
import { mockMessageSchema } from "@agent-platform/api-contracts";
import {
  decodeFrame,
  encodeFrame,
  now,
  type Frame,
  type Message,
  type MessageEvent,
  type Segment,
} from "@agent-platform/protocol";
import { EventLog } from "./event-log.js";

export function createMockConnector(options: {
  databasePath: string;
  token: string;
  fixture?: Pick<Extract<Frame, { kind: "hello" }>["payload"], "connectorId"> & {
    maxTextLength: number;
    segments: Segment["type"][];
  };
}) {
  const app = Fastify({ bodyLimit: 32_768 });
  const log = new EventLog(options.databasePath, options.fixture?.connectorId);
  const wss = new WebSocketServer({ server: app.server, path: "/ws", maxPayload: 1024 * 1024 });
  const clients = new Set<WebSocket>();
  const send = (socket: WebSocket, frame: Frame) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(encodeFrame(frame));
  };
  const broadcast = (event: MessageEvent) => {
    for (const client of clients) send(client, event);
  };
  const publishMessage = (message: Message) => broadcast(log.append(message, false));
  wss.on("connection", (socket) => {
    let authenticated = false;
    let resumed = false;
    const timer = setTimeout(() => socket.terminate(), 10_000);
    send(socket, {
      v: 1,
      kind: "hello",
      ts: now(),
      payload: {
        connectorId: log.connectorId,
        protocol: 1,
        lastAckSeq: 0,
        capabilities: {
          messageEdit: false,
          messageRecall: false,
          reaction: false,
          typing: false,
          quote: true,
          mention: true,
          segments: options.fixture?.segments ?? ["text", "mention", "quote", "media"],
          maxTextLength: options.fixture?.maxTextLength ?? 20_000,
          historyFetch: false,
        },
      },
    });
    socket.on("message", (raw) => {
      try {
        const frame = decodeFrame(raw.toString());
        if (!authenticated) {
          if (frame.kind !== "auth" || frame.payload.token !== options.token) {
            socket.close(1008, "Unauthorized");
            return;
          }
          authenticated = true;
          clearTimeout(timer);
          send(socket, { v: 1, kind: "ready", ts: now(), payload: {} });
          return;
        }
        if (frame.kind === "resume") {
          if (frame.payload.fromSeq > log.head()) {
            send(socket, {
              v: 1,
              kind: "error",
              ts: now(),
              payload: {
                code: "resume_gap",
                message: "续传水位超出连接器事件日志；需要人工检查数据文件",
              },
            });
            return;
          }
          for (const event of log.after(frame.payload.fromSeq)) send(socket, event);
          resumed = true;
          clients.add(socket);
        } else if (frame.kind === "ping")
          send(socket, { v: 1, kind: "pong", ts: now(), payload: {} });
        else if (frame.kind === "action" && resumed) {
          const previous = log.action(frame.id);
          if (previous) {
            send(socket, {
              v: 1,
              kind: "result",
              id: frame.id,
              ts: now(),
              payload: { ok: true, data: { messageId: previous } },
            });
            return;
          }
          const message: Message = {
            messageId: crypto.randomUUID(),
            conversation: frame.payload.conversation,
            sender: {
              platform: frame.payload.conversation.platform,
              userId: "bot",
              nickname: "Agent",
            },
            segments: frame.payload.segments,
            sentAt: now(),
          };
          const event = log.recordAction(frame.id, message);
          send(socket, {
            v: 1,
            kind: "result",
            id: frame.id,
            ts: now(),
            payload: { ok: true, data: { messageId: message.messageId } },
          });
          broadcast(event);
        }
      } catch {
        socket.close(1008, "Invalid frame");
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      clients.delete(socket);
    });
  });
  app.post("/messages", async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${options.token}` || request.headers.origin)
      return reply.code(403).send({ error: "Forbidden" });
    const parsed = mockMessageSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid simulator message" });
    const input = parsed.data;
    const segments: Segment[] = [{ type: "text", text: input.text }, ...(input.media ?? [])];
    if (input.mentionBot)
      segments.unshift({ type: "mention", user: { platform: "mock", userId: "bot" } });
    if (input.quoteMessageId) segments.unshift({ type: "quote", messageId: input.quoteMessageId });
    const message: Message = {
      messageId: crypto.randomUUID(),
      conversation: {
        platform: "mock",
        conversationId: input.conversationId,
        kind: "group",
        name: input.conversationId,
      },
      sender: { platform: "mock", userId: input.userId, nickname: input.nickname },
      segments,
      sentAt: now(),
    };
    publishMessage(message);
    return reply.code(201).send({ messageId: message.messageId });
  });
  app.addHook("preClose", async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  app.addHook("onClose", async () => {
    log.close();
  });
  // In-process fixture entry point; it is not exposed as an HTTP route.
  return Object.assign(app, { publishMessage });
}
