import { useEffect, useRef, useState } from "react";
import { errorMessage } from "./useResource.js";

export function useAction() {
  const lock = useRef(false);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function execute<T>(
    task: () => Promise<T>,
    message: string,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (lock.current) return { ok: false };
    lock.current = true;
    setPending(true);
    setError(null);
    setSuccess(null);
    try {
      const value = await task();
      if (mounted.current) setSuccess(message);
      return { ok: true, value };
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
      return { ok: false };
    } finally {
      lock.current = false;
      if (mounted.current) setPending(false);
    }
  }
  return {
    pending,
    error,
    success,
    execute,
    reset: () => {
      setError(null);
      setSuccess(null);
    },
  };
}
