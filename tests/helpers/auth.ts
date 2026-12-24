export const TEST_API_TOKEN = "test-api-token-for-automated-suite";

type InjectOpts = string | ({ headers?: Record<string, string | string[] | undefined> } & Record<string, unknown>);

/**
 * Attaches a default Bearer API_TOKEN header to `app.inject(...)` calls when the caller
 * has not explicitly supplied an Authorization or Cookie header.
 */
export function attachTestAuth<T extends { app: { inject: (...args: any[]) => any } }>(
  instance: T,
  token = TEST_API_TOKEN,
): T {
  const rawInject = instance.app.inject.bind(instance.app);
  instance.app.inject = (opts: InjectOpts) => {
    if (typeof opts === "string") {
      return rawInject({
        method: "GET",
        url: opts,
        headers: { authorization: `Bearer ${token}` },
      });
    }
    const headers = new Map(
      Object.entries(opts?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    if (!headers.has("authorization") && !headers.has("cookie")) {
      return rawInject({
        ...opts,
        headers: {
          ...opts?.headers,
          authorization: `Bearer ${token}`,
        },
      });
    }
    return rawInject(opts);
  };
  return instance;
}
