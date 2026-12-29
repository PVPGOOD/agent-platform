import { useEffect, useState } from "react";
import type { ApiClient, NetworkProxySettingsView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Input } from "../../components/ui/Fields.js";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { useAction } from "../../hooks/useAction.js";

const SOURCE_LABEL: Record<NetworkProxySettingsView["effectiveSource"], string> = {
  settings: "设置生效",
  env: "环境变量生效",
  none: "直连",
};

export function NetworkProxySettings({ api }: { api: ApiClient }) {
  const [settings, setSettings] = useState<NetworkProxySettingsView | null>(null);
  const [proxyUrl, setProxyUrl] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const [loaded, setLoaded] = useState(false);
  const action = useAction();

  useEffect(() => {
    let active = true;
    void api
      .networkProxySettings()
      .then((res) => {
        if (!active) return;
        setSettings(res);
        setProxyUrl(res.proxyUrl);
        setNoProxy(res.noProxy);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [api]);

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (!settings) return;
    void action.execute(async () => {
      const updated = await api.updateNetworkProxySettings({
        revision: settings.revision,
        proxyUrl: proxyUrl.trim(),
        noProxy: noProxy.trim(),
      });
      setSettings(updated);
      setProxyUrl(updated.proxyUrl);
      setNoProxy(updated.noProxy);
    }, "宿主代理配置已保存并立即生效。");
  };

  const handleClear = () => {
    if (!settings) return;
    void action.execute(async () => {
      const updated = await api.updateNetworkProxySettings({
        revision: settings.revision,
        proxyUrl: "",
        noProxy: "",
      });
      setSettings(updated);
      setProxyUrl(updated.proxyUrl);
      setNoProxy(updated.noProxy);
    }, "已清空设置代理，将回退环境变量或直连。");
  };

  return (
    <Section
      title="宿主网络代理"
      description="统一作用于模型请求、MCP 扩展插件、内置浏览器、更新下载与代码沙箱（沙箱单独填写时优先使用沙箱配置）。保存后即时生效，无需重启。"
    >
      <div className="surface-body compact-stack">
        {settings && (
          <div className="origin-list">
            <div className="origin-item">
              <span className="audit-mono">
                {settings.effectiveProxyUrl ?? "未配置代理（直接出站）"}
              </span>
              <span className="audit-badge">{SOURCE_LABEL[settings.effectiveSource]}</span>
            </div>
            {settings.envProxyUrl && settings.effectiveSource === "settings" && (
              <div className="origin-item">
                <span className="audit-mono">{settings.envProxyUrl}</span>
                <span className="audit-badge">启动环境变量（已被设置覆盖）</span>
              </div>
            )}
          </div>
        )}

        <form className="compact-stack" onSubmit={handleSave}>
          <Input
            label="代理地址（HTTP / HTTPS）"
            type="url"
            disabled={!loaded || action.pending}
            value={proxyUrl}
            onChange={(e) => {
              setProxyUrl(e.target.value);
              action.reset();
            }}
            placeholder="http://127.0.0.1:7897"
            description="留空则回退启动环境变量（HTTP_PROXY / HTTPS_PROXY）或直连。"
          />
          <Input
            label="直连白名单（NO_PROXY，可选）"
            type="text"
            disabled={!loaded || action.pending}
            value={noProxy}
            onChange={(e) => {
              setNoProxy(e.target.value);
              action.reset();
            }}
            placeholder="127.0.0.1,localhost,[::1],.local"
            description="逗号分隔域名或 IP；本机回环地址始终自动直连。"
          />

          <ActionFeedback error={action.error} success={action.success} />

          <div className="form-actions">
            <Button
              type="submit"
              variant="primary"
              loading={action.pending}
              disabled={!loaded || !settings}
            >
              保存并生效
            </Button>
            {settings?.proxyUrl && (
              <Button type="button" variant="ghost" disabled={action.pending} onClick={handleClear}>
                清空设置代理
              </Button>
            )}
          </div>
        </form>
      </div>
    </Section>
  );
}
