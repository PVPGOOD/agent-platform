import { useEffect, useReducer, useState } from "react";
import { ApiError } from "@agent-platform/api-contracts";
import {
  clearResourceCache,
  readResourceCache,
  writeResourceCache,
} from "../lib/resource-cache.js";

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return "需要 API 认证。请在左侧导航打开「控制台设置」，输入服务端的 API token。";
    if (error.code === "REVISION_CONFLICT")
      return "配置已被更新。请刷新数据后重新编辑，避免覆盖其他修改。";
    return error.message;
  }
  return "请求未完成。请检查平台服务是否启动，并重试操作。";
}

export function useResource<T>(
  load: () => Promise<T>,
  interval?: number,
  cache?: { scope: object; key: string },
) {
  const scope = cache?.scope;
  const key = cache?.key;
  const [state, setState] = useState<{
    load: typeof load;
    scope: typeof scope;
    key: typeof key;
    data: T | null;
    error: string | null;
  }>();
  const [version, refresh] = useReducer((value) => value + 1, 0);
  const current = state?.load === load && state.scope === scope && state.key === key ? state : null;
  const cached = scope && key !== undefined ? readResourceCache<T>(scope, key) : undefined;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const matches = (previous: typeof state) =>
      previous?.load === load && previous.scope === scope && previous.key === key;
    setState((previous) =>
      matches(previous) && previous?.error ? { ...previous, error: null } : previous,
    );
    const fetchData = async () => {
      try {
        const result = await load();
        if (active) {
          if (scope && key !== undefined) writeResourceCache(scope, key, result);
          setState({ load, scope, key, data: result, error: null });
        }
      } catch (cause) {
        if (active) {
          const denied =
            cause instanceof ApiError && (cause.status === 401 || cause.status === 403);
          if (denied && scope) clearResourceCache(scope);
          const fallback =
            scope && key !== undefined ? readResourceCache<T>(scope, key) : undefined;
          setState((previous) => ({
            load,
            scope,
            key,
            data: denied
              ? null
              : ((matches(previous) ? previous?.data : undefined) ?? fallback ?? null),
            error: errorMessage(cause),
          }));
        }
      } finally {
        if (active && interval) timer = setTimeout(() => void fetchData(), interval);
      }
    };
    void fetchData();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load, interval, version, scope, key]);
  const data = current ? current.data : (cached ?? null);
  const error = current?.error ?? null;
  return { data, error, loading: data === null && error === null, refresh };
}
