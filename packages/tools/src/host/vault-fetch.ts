import type {
  ExtensionHost,
  HostFetchOptions,
  HostFetchResponse,
  HostSecretSlotRule,
} from "./types.js";

export interface VaultFetchOptions {
  /** Declared secret slot allowlist from the plugin manifest. */
  rules: readonly HostSecretSlotRule[];
  /** Host-only single secret resolver (never exposed to plugin code). */
  resolveSecret?: (slot: string) => string | null;
  /** Host-only multi-key secret pool resolver (never exposed to plugin code). */
  resolveSecrets?: (slot: string) => readonly string[];
  /** Read non-secret config field value for dynamic origin checks (e.g. "endpoint"). */
  resolveConfigField?: (field: string) => string | undefined;
  http: ExtensionHost["http"];
}

/**
 * Create a scoped vault proxy for an extension plugin.
 * The host enforces HTTPS + origin allowlist (or exact configured endpoint origin)
 * and injects auth headers on the plugin's behalf with multi-key failover.
 */
export function createVaultFetch(options: VaultFetchOptions): ExtensionHost["vault"] {
  const rulesBySlot = new Map(options.rules.map((rule) => [rule.slot, rule]));

  const listSecrets = (slot: string): string[] => {
    if (options.resolveSecrets) {
      const arr = options.resolveSecrets(slot).filter((s) => Boolean(s && s.trim()));
      if (arr.length) return [...arr];
    }
    const single = options.resolveSecret?.(slot);
    return single?.trim() ? [single.trim()] : [];
  };

  return {
    hasSecret(slot: string): boolean {
      return listSecrets(slot).length > 0;
    },
    secretCount(slot: string): number {
      return listSecrets(slot).length;
    },
    async fetchWithSecret(
      slot: string,
      rawUrl: string,
      fetchOptions?: HostFetchOptions,
    ): Promise<HostFetchResponse> {
      const rule = rulesBySlot.get(slot);
      if (!rule) {
        throw new Error(`Secret slot "${slot}" is not declared by this plugin`);
      }
      const url = new URL(rawUrl);
      const allowedByStatic = rule.allowedOrigins.includes(url.origin);
      let allowedByConfig = false;
      if (rule.allowConfiguredOriginFromField && options.resolveConfigField) {
        const rawEndpoint = options.resolveConfigField(rule.allowConfiguredOriginFromField);
        if (rawEndpoint) {
          try {
            const configured = new URL(rawEndpoint);
            allowedByConfig =
              (configured.protocol === "https:" || configured.protocol === "http:") &&
              configured.origin === url.origin;
          } catch {
            allowedByConfig = false;
          }
        }
      }
      if (!allowedByConfig && url.protocol !== "https:") {
        throw new Error(`Vault-authenticated requests require HTTPS: ${rawUrl}`);
      }
      if (!allowedByStatic && !allowedByConfig) {
        throw new Error(`Origin "${url.origin}" is not allowed for secret slot "${slot}"`);
      }
      const secrets = listSecrets(slot);
      if (!secrets.length) {
        throw new Error(`Secret slot "${slot}" is not configured`);
      }
      const headerName = rule.headerName ?? "Authorization";
      const headerPrefix = rule.headerPrefix ?? "Bearer ";
      let lastResponse: HostFetchResponse | undefined;
      for (let i = 0; i < secrets.length; i++) {
        const res = await options.http.fetchPublic(url.href, {
          ...fetchOptions,
          headers: {
            ...(fetchOptions?.headers ?? {}),
            [headerName]: `${headerPrefix}${secrets[i]}`,
          },
        });
        lastResponse = res;
        // Rotate to next key only on auth/rate-limit errors when multiple keys are configured.
        if (
          i < secrets.length - 1 &&
          (res.status === 401 || res.status === 403 || res.status === 429)
        ) {
          continue;
        }
        return res;
      }
      return lastResponse!;
    },
  };
}
