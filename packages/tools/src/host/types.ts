import type { ParsedFeedItem } from "./rss.js";

export interface HostFetchOptions {
  method?: "GET" | "POST";
  headers?: Readonly<Record<string, string>>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface HostFetchResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Record<string, string>;
  text: string;
  json(): unknown;
}

export interface HostFetchBytesResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

export interface HostSecretSlotRule {
  slot: string;
  allowedOrigins: readonly string[];
  /** Optional: allow matching the exact origin of a user-configured URL field (e.g. "endpoint"). */
  allowConfiguredOriginFromField?: string;
  headerName?: string;
  headerPrefix?: string;
  label?: string;
  description?: string;
  placeholder?: string;
  multiple?: boolean;
  maxItems?: number;
}

export interface HostExtractedHtml {
  title: string | null;
  description: string | null;
  content: string;
  links: Array<{ url: string; text: string }>;
  imageCandidates: string[];
}

export interface HostStorage {
  /** Read a JSON value from this plugin's isolated persistent namespace. */
  get<T = unknown>(key: string): T | null;
  /** Persist a bounded JSON value inside this plugin's isolated namespace. */
  set(key: string, value: unknown): void;
  /** Remove a key from this plugin's isolated namespace. */
  delete(key: string): void;
  /** List keys in this plugin's namespace (optionally filtered by prefix). */
  listKeys(prefix?: string): string[];
}

export interface ExtensionHost {
  readonly http: {
    fetchPublic(url: string, options?: HostFetchOptions): Promise<HostFetchResponse>;
    fetchPublicBytes(url: string, options?: HostFetchOptions): Promise<HostFetchBytesResponse>;
  };
  readonly text: {
    stripHtml(raw: string): string;
    extractReadableHtml(
      html: string,
      url: string,
      options?: { includeLinks?: boolean; docsQuery?: string },
    ): Promise<HostExtractedHtml>;
    extractHtmlContent(html: string, url: string, includeLinks?: boolean): HostExtractedHtml;
    sanitizeMarkdown(raw: string): string;
    parseFeed(xml: string, maxItems?: number): ParsedFeedItem[];
    findFocus(text: string, focus: string): { index: number } | undefined;
    docsLinks(
      content: string,
      baseUrl: string,
      query: string,
    ): Array<{ url: string; title: string }>;
  };
  readonly storage: HostStorage;
  readonly browser?: {
    detect(preferredPath?: string): string | null;
    render(
      url: string,
      options?: { browserPath?: string; timeoutMs?: number; signal?: AbortSignal },
    ): Promise<string>;
  };
  readonly vault: {
    /**
     * Execute an outbound request injecting a host-managed secret header.
     * Supports automatic rotation across multi-key pools without exposing plaintext secrets.
     */
    fetchWithSecret(
      slot: string,
      url: string,
      options?: HostFetchOptions,
    ): Promise<HostFetchResponse>;
    /** Returns only boolean/count metadata, never plaintext secrets. */
    hasSecret(slot: string): boolean;
    secretCount(slot: string): number;
  };
  readonly catalogDir?: string;
}

export interface ExtensionToolSchema {
  type: "object";
  required?: readonly string[];
  additionalProperties?: boolean;
  properties: Readonly<
    Record<
      string,
      {
        type: "string" | "number" | "integer" | "boolean" | "array";
        description?: string;
        enum?: readonly (string | number | boolean)[];
        default?: unknown;
        minLength?: number;
        maxLength?: number;
        minimum?: number;
        maximum?: number;
        maxItems?: number;
        items?: { type?: "string" | "number" | "integer" | "boolean" };
      }
    >
  >;
}

export interface ExtensionPluginField {
  key: string;
  kind: "text" | "boolean" | "number";
  label: string;
  description?: string;
  placeholder?: string;
  default: string | boolean | number;
  min?: number;
  max?: number;
}

export interface ExtensionPluginToolset {
  id: string;
  label: string;
  defaultEnabled?: boolean;
}

export interface ExtensionPluginUiViewMeta {
  id: string;
  label: string;
  description?: string;
}

export interface ExtensionToolManifest {
  name: string;
  description: string;
  toolset?: string;
  requiredRole: "member" | "admin" | "owner";
  risk: "read" | "write" | "external";
  timeoutMs?: number;
  inputSchema: ExtensionToolSchema;
}

export interface ExtensionPluginManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  navLabel?: string;
  icon?: "git-branch" | "terminal" | "search" | "globe" | "wrench";
  description?: string;
  category: "research" | "sandbox" | "external";
  defaultEnabled?: boolean;
  /** Agents that automatically receive all current and future tools from this plugin by default. */
  defaultAssignAgents?: readonly string[];
  secretSlots: readonly HostSecretSlotRule[];
  fields?: readonly ExtensionPluginField[];
  toolsets?: readonly ExtensionPluginToolset[];
  uiViews?: readonly ExtensionPluginUiViewMeta[];
  tools: readonly ExtensionToolManifest[];
}

export interface ExtensionPluginResult {
  text?: string;
  sources?: readonly { url: string; title: string; snippet?: string }[];
  data?: unknown;
}

export interface ExtensionPluginCheckResult {
  status: "ok" | "auth" | "limited" | "unavailable" | "unchecked";
  summary: string;
  tools?: readonly ExtensionToolManifest[];
}

export interface ExtensionPluginUiResult {
  viewId: string;
  title?: string;
  state: Record<string, string | number | boolean>;
  nodes: unknown[];
}

export interface ExtensionCallContext {
  signal?: AbortSignal;
  config?: Readonly<Record<string, string | number | boolean>>;
  enabledToolsets?: readonly string[];
}

export interface ExtensionPluginModule {
  manifest: ExtensionPluginManifest;
  call(
    toolName: string,
    args: Record<string, unknown>,
    host: ExtensionHost,
    context?: ExtensionCallContext,
  ): Promise<ExtensionPluginResult>;
  check?(host: ExtensionHost, context?: ExtensionCallContext): Promise<ExtensionPluginCheckResult>;
  renderView?(
    viewId: string,
    request: {
      state?: Record<string, string | number | boolean>;
      action?: { id: string; payload?: Record<string, string | number | boolean> };
    },
    host: ExtensionHost,
    context?: ExtensionCallContext,
  ): Promise<ExtensionPluginUiResult>;
  handleAction?(
    actionId: string,
    payload: unknown,
    host: ExtensionHost,
    context?: ExtensionCallContext,
  ): Promise<unknown>;
}
