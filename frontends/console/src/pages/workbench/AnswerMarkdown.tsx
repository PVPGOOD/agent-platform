import { isValidElement, memo, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

function extractCodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractCodeText(node.props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  let lang = "";
  let rawCode = "";
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const match = /language-([\w+-]+)/i.exec(children.props.className ?? "");
    if (match?.[1]) lang = match[1].toLowerCase();
    rawCode = extractCodeText(children.props.children).replace(/\n$/, "");
  } else {
    rawCode = extractCodeText(children).replace(/\n$/, "");
  }

  const handleCopy = () => {
    if (!rawCode) return;
    void navigator.clipboard?.writeText(rawCode).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="answer-code-block">
      <div className="answer-code-head">
        <span className="answer-code-lang">{lang || "code"}</span>
        {rawCode && (
          <button
            type="button"
            className="answer-code-copy"
            aria-label={copied ? "已复制代码" : "复制代码"}
            onClick={handleCopy}
          >
            {copied ? (
              <>
                <Check size={12} strokeWidth={2} aria-hidden="true" />
                已复制
              </>
            ) : (
              <>
                <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
                复制
              </>
            )}
          </button>
        )}
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const components: Components = {
  h1: "h3",
  h2: "h4",
  h3: "h5",
  h4: "h6",
  h5: "h6",
  h6: "h6",
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span>{alt ? `[图片：${alt}]` : "[图片]"}</span>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => (
    <div className="answer-markdown-table" role="region" aria-label="回复表格" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
};

export const AnswerMarkdown = memo(function AnswerMarkdown({ text }: { text: string }) {
  return (
    <div className="answer-markdown">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={(url) => (/^https?:\/\//i.test(url) ? url : "")}
      >
        {text}
      </Markdown>
    </div>
  );
});
