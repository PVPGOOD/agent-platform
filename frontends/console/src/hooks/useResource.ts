import { useEffect, useReducer, useRef, useState } from "react";
import { ApiError } from "@agent-platform/api-contracts";

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return "需要 API 认证。请打开右上角的认证设置，输入服务端的 API token。";
    if (error.status === 409) return "配置已被更新。请刷新数据后重新编辑，避免覆盖其他修改。";
    return error.message;
  }
  return "请求未完成。请检查平台服务是否启动，并重试操作。";
}

export function useResource<T>(load: () => Promise<T>, interval?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [version, refresh] = useReducer((value) => value + 1, 0);
  const previousLoad = useRef(load);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (previousLoad.current !== load) {
      setData(null);
      previousLoad.current = load;
    }
    setLoading(true);
    setError(null);
    const fetchData = async () => {
      try {
        const result = await load();
        if (active) {
          setData(result);
          setError(null);
        }
      } catch (cause) {
        if (active) setError(errorMessage(cause));
      } finally {
        if (active) {
          setLoading(false);
          if (interval) timer = setTimeout(() => void fetchData(), interval);
        }
      }
    };
    void fetchData();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load, interval, version]);
  return { data, error, loading, refresh };
}
