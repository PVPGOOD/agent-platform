import { useState } from "react";
import { ApiClient, ApiError, type AuthSessionView } from "@agent-platform/api-contracts";
import { Button } from "../components/ui/Button.js";
import { Checkbox, Input, PasswordField } from "../components/ui/Fields.js";

export function Login({
  api,
  session,
  loading,
  error,
  onAuthenticated,
  onRetry,
}: {
  api: ApiClient;
  session: AuthSessionView | null;
  loading: boolean;
  error: string | null;
  onAuthenticated(next: AuthSessionView): void;
  onRetry(): void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const isSetup = Boolean(session?.setupRequired);
  const displayedError = formError ?? error;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      const next = isSetup
        ? await api.setupOwner({ name: name.trim(), email: email.trim(), password })
        : await api.login({ email: email.trim(), password, rememberMe });
      setPassword("");
      onAuthenticated(next);
    } catch (cause) {
      if (cause instanceof ApiError) setFormError(cause.message);
      else setFormError("登录请求失败，请检查服务端是否正常运行。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-page" aria-label="控制台登录">
      <div className="login-card surface">
        <div className="login-brand">
          <div>
            <h1>Agent platform</h1>
            {isSetup && <p className="login-subtitle">首次使用，请初始化管理员账号</p>}
          </div>
        </div>

        {displayedError && (
          <div className="login-alert" role="alert">
            <span>{displayedError}</span>
          </div>
        )}

        {loading && !session ? (
          <p className="login-hint">正在检查登录状态…</p>
        ) : !session ? (
          <div className="login-actions">
            <p className="login-hint">无法连接平台服务，请确认后端已启动。</p>
            <Button variant="primary" onClick={onRetry}>
              重新检查
            </Button>
          </div>
        ) : (
          <form className="login-actions" onSubmit={(e) => void handleSubmit(e)}>
            {isSetup && (
              <Input
                label="管理员名称"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                autoComplete="name"
                placeholder="例如：Owner"
              />
            )}
            <Input
              label="邮箱"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              placeholder="admin@example.com"
            />
            <PasswordField
              label="密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={isSetup ? 8 : 1}
              autoComplete={isSetup ? "new-password" : "current-password"}
              description={isSetup ? "至少 8 位字符，初始化后将关闭公开注册。" : undefined}
            />
            {!isSetup && (
              <Checkbox
                label="记住登录状态"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
              />
            )}
            <Button type="submit" variant="primary" loading={submitting}>
              {isSetup ? "初始化并登录" : "登录"}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
