export interface Diagnostic {
  file: string;
  message: string;
  severity: "error" | "warning";
}
export interface Executor {
  ensureSandbox(conversationId: string): Promise<{ id: string }>;
  diagnose(
    sandboxId: string,
    files: string[],
  ): Promise<{ verified: boolean; diagnostics: Diagnostic[] }>;
}

export class MockExecutor implements Executor {
  async ensureSandbox(conversationId: string): Promise<{ id: string }> {
    return { id: `mock:${conversationId}` };
  }
  async diagnose(): Promise<{ verified: boolean; diagnostics: Diagnostic[] }> {
    return { verified: false, diagnostics: [] };
  }
}
