import { useCallback, useEffect, useState } from "react";
import type {
  ApiClient,
  McpUiAction,
  McpUiResponse,
  McpUiScalar,
  McpUiState,
} from "@agent-platform/api-contracts";
import { LoadError, Skeleton } from "../ui/Feedback.js";
import { McpUiRenderer } from "./McpUiRenderer.js";

export function McpUiViewHost({
  api,
  mcpId,
  viewId,
}: {
  api: ApiClient;
  mcpId: string;
  viewId: string;
}) {
  const [data, setData] = useState<McpUiResponse | null>(null);
  const [state, setState] = useState<McpUiState>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (nextState?: McpUiState, action?: McpUiAction) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.mcpUiView(mcpId, viewId, {
          ...(nextState ? { state: nextState } : {}),
          ...(action ? { action } : {}),
        });
        setData(res);
        setState(res.state);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载组件视图失败");
      } finally {
        setLoading(false);
      }
    },
    [api, mcpId, viewId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  if (error && !data) {
    return <LoadError message={error} retry={() => void load(state)} />;
  }
  if (!data && loading) {
    return (
      <div className="surface surface-body">
        <Skeleton rows={4} />
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="mcp-ui-host" aria-busy={loading}>
      {error && <LoadError message={error} retry={() => void load(state)} />}
      <McpUiRenderer
        nodes={data.nodes}
        handlers={{
          busy: loading,
          onStateChange(key: string, value: McpUiScalar) {
            const next = { ...state, [key]: value };
            setState(next);
            void load(next);
          },
          onAction(action: McpUiAction) {
            void load(state, action);
          },
        }}
      />
    </div>
  );
}
