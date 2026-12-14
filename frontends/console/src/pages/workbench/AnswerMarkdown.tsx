import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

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
