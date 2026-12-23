import { useState } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { Button } from "./ui/Button.js";

export function RevealSecretControl({
  label = "查看已保存密钥",
  load,
}: {
  label?: string;
  load: () => Promise<{ value: string | null }>;
}) {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const toggle = async () => {
    if (value !== null) {
      setValue(null);
      setCopied(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await load();
      if (res.value === null) {
        setError("未找到已保存的密钥");
      } else {
        setValue(res.value);
      }
    } catch {
      setError("读取密钥失败");
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败");
    }
  };

  return (
    <div className="compact-stack">
      <div className="row wrap">
        <Button type="button" variant="ghost" loading={loading} onClick={() => void toggle()}>
          {value !== null ? (
            <EyeOff size={14} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
          )}
          {value !== null ? "隐藏密钥" : label}
        </Button>
        {value !== null && (
          <Button type="button" variant="ghost" onClick={() => void copy()}>
            {copied ? (
              <Check size={14} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
            )}
            {copied ? "已复制" : "复制"}
          </Button>
        )}
      </div>
      {value !== null && (
        <input
          type="text"
          readOnly
          value={value}
          aria-label="已保存密钥"
          className="ui-input mono"
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
      {error && <p className="caption">{error}</p>}
    </div>
  );
}
