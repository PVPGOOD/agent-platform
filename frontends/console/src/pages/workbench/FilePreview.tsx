import { memo, useMemo, useState } from "react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Code, Eye, Copy, Check, FileText } from "lucide-react";
import type { WorkspaceResponse } from "@agent-platform/api-contracts";

type Preview = Extract<WorkspaceResponse, { action: "preview" }>;
const Highlight = memo(function Highlight({ text, lang }: { text: string; lang: string }) {
  const html = useMemo(
    () =>
      hljs.getLanguage(lang)
        ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
        : null,
    [text, lang],
  );
  return html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>;
});
function staticHtml(text: string) {
  const safe = DOMPurify.sanitize(text, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "form",
      "input",
      "button",
      "base",
      "meta",
      "link",
      "object",
      "embed",
      "iframe",
      "video",
      "audio",
      "source",
    ],
    FORBID_ATTR: ["href", "srcset", "action", "formaction", "target", "ping"],
  });
  return (
    "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\"><style>body{font:14px/1.6 system-ui;overflow-wrap:anywhere}img{max-width:100%}</style>" +
    safe
  );
}
export default function FilePreview({
  file,
  preview,
  error,
}: {
  file: string;
  preview?: Preview | undefined;
  error: string;
}) {
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState("");
  const lang = file.split(".").pop()?.toLowerCase() ?? "";
  const md = ["md", "markdown"].includes(lang),
    html = ["htm", "html"].includes(lang);
  const text = preview?.text ?? "";
  const markup = useMemo(() => (html && text ? staticHtml(text) : ""), [html, text]);
  return (
    <section aria-label="文件预览">
      <header>
        <FileText size={15} />
        <span title={file}>{file.split("/").pop() || "文件预览"}</span>
        {preview && (
          <small>
            {preview.bytes.toLocaleString()} B{" "}
            {preview.truncated && !preview.binary && "· 仅前 64 KiB"}
          </small>
        )}
        {(md || html) && text && (
          <button
            aria-label={source ? "渲染预览" : "查看源码"}
            title={source ? "渲染预览" : "查看源码"}
            onClick={() => setSource(!source)}
          >
            {source ? <Eye size={16} /> : <Code size={16} />}
          </button>
        )}
        {text && (
          <button
            aria-label="复制预览内容"
            onClick={() =>
              void navigator.clipboard.writeText(text).then(
                () => setCopied("已复制"),
                () => setCopied("请手动复制"),
              )
            }
            title={copied || "复制预览内容"}
          >
            {copied === "已复制" ? <Check size={16} /> : <Copy size={16} />}
          </button>
        )}
      </header>
      {preview?.png ? (
        <div className="sb-png">
          <img alt={file} src={"data:image/png;base64," + preview.png} />
        </div>
      ) : !text ? (
        <div className="sb-empty">
          <FileText size={30} />
          {error ||
            (!file
              ? "选择文件查看内容"
              : !preview
                ? "正在读取…"
                : preview.binary
                  ? "暂不支持预览该二进制文件或图片过大"
                  : "空文件")}
        </div>
      ) : html && !source ? (
        <iframe sandbox="" referrerPolicy="no-referrer" title="静态 HTML 预览" srcDoc={markup} />
      ) : md && !source ? (
        <div className="answer-markdown sb-markdown">
          <Markdown
            remarkPlugins={[gfm]}
            skipHtml
            components={{
              img: ({ alt }) => <em>{alt || "图片"}</em>,
              a: ({ children }) => <span>{children}</span>,
              code: ({ className, children }) => (
                <Highlight
                  lang={className?.replace("language-", "") ?? ""}
                  text={String(children)}
                />
              ),
            }}
          >
            {text}
          </Markdown>
        </div>
      ) : (
        <pre>
          <Highlight text={text} lang={html ? "xml" : lang} />
        </pre>
      )}
    </section>
  );
}
