import { now } from "@agent-platform/protocol";
import { parseStreamingSegments, type AgentDefinition } from "@agent-platform/domains";
import type {
  ModelAttachment,
  ModelMessage,
  ModelRequest,
  ModelRouter,
  ModelTool,
  ModelToolCall,
} from "@agent-platform/models";
import type { ExecutionNode } from "@agent-platform/store";

export interface ExecutionLedger {
  modelCalls: number;
  toolCalls: number;
  outputTokens: number;
  maxModelCalls: number;
  maxToolCalls: number;
  maxOutputTokens: number;
}
export interface ExecutionEnvironment {
  runId: string;
  parentId: string | null;
  depth: number;
  save(node: ExecutionNode): void;
  tools: ModelTool[];
  invoke(call: ModelToolCall, parentId: string, signal: AbortSignal): Promise<unknown>;
  validateOutput?(output: string): string;
  ledger: ExecutionLedger;
}
export interface AgentInput {
  input: string;
  /** Optional formatted user message (e.g. with timestamp & speaker identity) sent in messages[]. */
  userMessage?: string;
  context: string;
  signal: AbortSignal;
  messages?: ModelMessage[];
  attachments?: ModelAttachment[];
  execution?: ExecutionEnvironment;
  onSegment?: (segment: string) => void;
}
export interface AgentResult {
  output: string;
  modelId: string;
  deliveredSegments?: number;
}
export type TraceSink = (stage: string, detail: string) => void;
export class ExecutionBudgetError extends Error {}
class OutputStartedError extends Error {}

export class AgentRunner {
  constructor(private readonly router: () => ModelRouter) {}
  async run(agent: AgentDefinition, input: AgentInput, trace: TraceSink): Promise<AgentResult> {
    const execution = input.execution;
    if (execution && execution.depth > 2)
      throw new ExecutionBudgetError("Subagent depth limit reached");
    const root: ExecutionNode = {
      id: crypto.randomUUID(),
      runId: execution?.runId ?? "",
      parentId: execution?.parentId ?? null,
      kind: "agent",
      name: agent.id,
      agentId: agent.id,
      state: "running",
      startedAt: now(),
      request: {
        revision: agent.configRevision ?? null,
        budget: agent.budget,
        allowedTools: agent.allowedTools,
        input: input.input,
      },
    };
    const started = performance.now();
    execution?.save(root);
    trace("agent.config", JSON.stringify(root.request));
    const deadline = AbortSignal.timeout(agent.budget.wallMs);
    const signal = AbortSignal.any([input.signal, deadline]);
    const candidates = this.router().options(agent.purpose, agent.id);
    const messages: ModelMessage[] = [
      ...(input.messages ?? []),
      {
        role: "user",
        content: input.userMessage ?? input.input,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      },
    ];
    const seenTools = new Set<string>();
    try {
      if (!candidates.length) throw new Error(`No available model configured for ${agent.id}`);
      for (let turn = 0; turn < 16; turn++) {
        signal.throwIfAborted();
        let response:
          | {
              text: string;
              calls: ModelToolCall[];
              modelId: string;
              nodeId: string;
              deliveredSegments: number;
            }
          | undefined;
        for (const { provider, model } of candidates) {
          signal.throwIfAborted();
          if (execution && ++execution.ledger.modelCalls > execution.ledger.maxModelCalls)
            throw new ExecutionBudgetError("Run model-call budget exceeded");
          trace(
            "route",
            `${agent.id}: ${agent.purpose} → ${model.modelId}; connection=${model.providerId}; remoteModel=${model.remoteModelId ?? model.modelId}`,
          );
          const tools =
            execution?.tools.filter((tool) => agent.allowedTools.includes(tool.name)) ?? [];
          const request: ModelRequest = {
            modelId: model.remoteModelId ?? model.modelId,
            purpose: agent.purpose,
            system: agent.instruction,
            input: input.input,
            context: input.context,
            messages: structuredClone(messages),
            maxOutputTokens: agent.budget.maxOutputTokens,
            ...(tools.length ? { tools } : {}),
            ...(agent.temperature === undefined ? {} : { temperature: agent.temperature }),
            ...(agent.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: agent.reasoningEffort }),
          };
          const node: ExecutionNode = {
            id: crypto.randomUUID(),
            runId: root.runId,
            parentId: root.id,
            kind: "llm",
            name: `${agent.purpose} · ${turn + 1}`,
            agentId: agent.id,
            state: "running",
            startedAt: now(),
            modelId: model.modelId,
            providerId: model.providerId,
            remoteModelId: request.modelId,
            contextWindow: model.contextWindow,
            purpose: agent.purpose,
            simulated: provider.simulated ?? false,
            request,
          };
          execution?.save(node);
          try {
            const result = await this.generate(
              provider,
              request,
              node,
              agent,
              signal,
              execution,
              trace,
              input.onSegment,
            );
            response = { ...result, modelId: model.modelId, nodeId: node.id };
            break;
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ExecutionBudgetError) throw error;
            trace(
              "route.failed",
              `Model ${model.modelId} failed; checking next configured candidate`,
            );
            if (error instanceof OutputStartedError)
              throw new Error("Model stream failed after output started; no automatic fallback");
          }
        }
        if (!response)
          throw new Error(
            "All configured model candidates failed; check credentials, model ID and provider availability",
          );
        if (!response.calls.length) {
          if (!response.text.trim()) throw new Error("Model did not produce a complete answer");
          const output = execution?.validateOutput?.(response.text) ?? response.text;
          root.state = "done";
          root.output = output;
          root.modelId = response.modelId;
          return {
            output,
            modelId: response.modelId,
            deliveredSegments: response.deliveredSegments,
          };
        }
        if (!execution) throw new Error("Tool execution is not configured");
        messages.push({ role: "assistant", content: response.text, toolCalls: response.calls });
        // Validate duplicate calls and ledger budget upfront, then execute concurrently (max 6 in flight).
        for (const call of response.calls) {
          const signature = `${call.name}:${JSON.stringify(call.args)}`;
          if (seenTools.has(signature))
            throw new ExecutionBudgetError("Repeated identical tool call detected");
          seenTools.add(signature);
          if (++execution.ledger.toolCalls > execution.ledger.maxToolCalls)
            throw new ExecutionBudgetError("Run tool-call budget exceeded");
        }
        const concurrency = Math.min(6, response.calls.length);
        const contents: string[] = new Array(response.calls.length);
        let nextIndex = 0;
        const worker = async () => {
          while (true) {
            const index = nextIndex++;
            if (index >= response.calls.length) return;
            const call = response.calls[index]!;
            const result = await execution.invoke(call, response.nodeId, signal);
            signal.throwIfAborted();
            const content = JSON.stringify(result);
            if (content.length > 64_000)
              throw new ExecutionBudgetError("Tool result exceeded context budget");
            contents[index] = content;
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        for (let index = 0; index < response.calls.length; index++) {
          const call = response.calls[index]!;
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: contents[index]!,
          });
        }
      }
      throw new ExecutionBudgetError("Agent turn limit reached");
    } catch (error) {
      const failure =
        deadline.aborted && signal.reason === deadline.reason
          ? new ExecutionBudgetError(`${agent.id} 超出执行时间预算（${agent.budget.wallMs} ms）`)
          : error;
      root.state = "failed";
      root.error = failure instanceof Error ? failure.message : "Agent execution failed";
      throw failure;
    } finally {
      root.endedAt = now();
      root.durationMs = Math.round(performance.now() - started);
      execution?.save(root);
    }
  }

  private async generate(
    provider: import("@agent-platform/models").ModelProvider,
    request: ModelRequest,
    node: ExecutionNode,
    agent: AgentDefinition,
    signal: AbortSignal,
    execution: ExecutionEnvironment | undefined,
    trace: TraceSink,
    onSegment?: (segment: string) => void,
  ): Promise<{ text: string; calls: ModelToolCall[]; deliveredSegments: number }> {
    const started = performance.now();
    let text = "";
    let thinking = "";
    const calls: ModelToolCall[] = [];
    let completed = false;
    let outputTokens = 0;
    let lastSave = 0;
    let deliveredSegments = 0;
    const segmentConfig = agent.responseSegment?.enabled ? agent.responseSegment : undefined;
    const snapshot = () => {
      const parsed = segmentConfig ? parseStreamingSegments(text, segmentConfig) : null;
      return {
        text,
        ...(thinking ? { thinking } : {}),
        ...(parsed
          ? {
              segments: parsed.completed,
              ...(parsed.currentText ? { segmentCurrent: parsed.currentText } : {}),
              segmentPending: parsed.pending,
              ...(parsed.fallbackText ? { segmentFallback: parsed.fallbackText } : {}),
              segmentSplit: segmentConfig!.splitDeliveries,
            }
          : {}),
        toolCalls: [...calls],
      };
    };
    try {
      for await (const event of provider.stream(request, signal)) {
        signal.throwIfAborted();
        if (completed) throw new Error("Model emitted events after end");
        let segmentClosedNow = false;
        if (event.type === "text_delta") {
          text += event.text;
          if (segmentConfig && onSegment) {
            const parsed = parseStreamingSegments(text, segmentConfig);
            while (parsed.completed.length > deliveredSegments) {
              const segment = parsed.completed[deliveredSegments]!;
              deliveredSegments++;
              segmentClosedNow = true;
              onSegment(segment);
            }
          }
        } else if (event.type === "thinking_delta") {
          if (thinking.length < 16_000) thinking = (thinking + event.text).slice(0, 16_000);
        } else if (event.type === "tool_call") {
          if (calls.some((call) => call.id === event.call.id))
            throw new Error("Duplicate tool call ID");
          calls.push(event.call);
        } else if (event.type === "first_token") {
          node.firstTokenAt ??= new Date(event.at).toISOString();
          node.ttftMs ??= Math.max(0, event.at - new Date(node.startedAt).getTime());
          trace("model.first_token", JSON.stringify(event));
        } else if (event.type === "usage") {
          node.usage = {
            input: event.input,
            output: event.output,
            estimated: provider.simulated ?? false,
            ...(event.cachedInput !== undefined &&
            Number.isSafeInteger(event.cachedInput) &&
            event.cachedInput >= 0 &&
            event.cachedInput <= event.input
              ? { cachedInput: event.cachedInput }
              : {}),
          };
          outputTokens = event.output;
          trace("model.usage", JSON.stringify(event));
        } else if (event.type === "end") {
          if (event.reason !== "stop" && event.reason !== "tool_use")
            throw new Error(`Model did not complete: ${event.reason}`);
          if (event.reason === "tool_use" && !calls.length)
            throw new Error("Tool-use completion is missing calls");
          completed = true;
        } else trace("model.start", JSON.stringify(event));
        if (
          text.length + JSON.stringify(calls).length > agent.budget.maxOutputCharacters ||
          outputTokens > agent.budget.maxOutputTokens ||
          calls.length > 40
        )
          throw new ExecutionBudgetError("Agent output budget exceeded");
        if (
          segmentClosedNow ||
          ((event.type === "text_delta" || event.type === "thinking_delta") &&
            (lastSave === 0 || performance.now() - lastSave > 40))
        ) {
          node.output = snapshot();
          execution?.save(node);
          lastSave = performance.now();
        }
      }
      if (!completed) throw new Error("Model did not produce a complete answer");
      node.state = "done";
      node.output = snapshot();
      return { text, calls, deliveredSegments };
    } catch (error) {
      node.state = "failed";
      node.error = signal.aborted
        ? "Request aborted or timed out"
        : error instanceof ExecutionBudgetError
          ? error.message
          : "Provider stream failed; raw upstream errors are not exposed";
      node.output = snapshot();
      if (error instanceof ExecutionBudgetError) throw error;
      if (text || calls.length || node.firstTokenAt) throw new OutputStartedError();
      throw error;
    } finally {
      if (execution) {
        execution.ledger.outputTokens += outputTokens || Math.ceil(text.length / 2);
        if (execution.ledger.outputTokens > execution.ledger.maxOutputTokens) {
          node.state = "failed";
          node.error = "Aggregate Run output budget exceeded";
        }
      }
      node.endedAt = now();
      node.durationMs = Math.round(performance.now() - started);
      execution?.save(node);
      if (execution && execution.ledger.outputTokens > execution.ledger.maxOutputTokens)
        throw new ExecutionBudgetError("Aggregate Run output budget exceeded");
    }
  }
}
