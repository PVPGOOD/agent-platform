import { useCallback, useState, useEffect, useEffectEvent, useRef, type FormEvent } from "react";
import { FileText, Paperclip, Send, Wrench, X } from "lucide-react";
import {
  maxUploadBytes,
  maxUploadFiles,
  maxInlineImageBytes,
  type ApiClient,
  type MessageView,
} from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Checkbox, Input } from "../../components/ui/Fields.js";

import { Alert, LoadError } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import { useAction } from "../../hooks/useAction.js";

import { number, formatFileSize } from "../../lib/format.js";

import type { RefObject } from "react";
import type { Conversations } from "./useConversations.js";

async function encodeUpload(file: File) {
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取附件，请重新选择"));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
  return { fileName: file.name, dataBase64 };
}

function FilePreview({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!/^image\/(png|jpeg|gif|webp)$/i.test(file.type)) {
      setUrl("");
      return;
    }
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url ? <img src={url} alt="" /> : <FileText size={18} aria-hidden="true" />;
}

export function MessageComposer({
  panel,
  api,
  conversation,
  action,
  composer,
  quote,
  setQuote,
  text,
  setText,
  onSent,
}: {
  panel: RefObject<HTMLElement | null>;
  api: ApiClient;
  conversation: Conversations;
  action: ReturnType<typeof useAction>;
  composer: RefObject<HTMLTextAreaElement | null>;
  quote: MessageView | null;
  setQuote: (value: MessageView | null) => void;
  text: string;
  setText: (value: string) => void;
  onSent: () => void;
}) {
  const { writable, sourceId, targetGroup, selectionKey, emptyDraft, activateDraft } = conversation;
  const [user, setUser] = useState("Alice");
  const [nickname, setNickname] = useState("Alice");
  const [mention, setMention] = useState(true);
  const picker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [fileError, setFileError] = useState("");
  useEffect(() => {
    setFiles([]);
    setFileError("");
  }, [sourceId, targetGroup]);
  const hasContent = !fileError && (!!text.trim() || files.length > 0);
  const totalSize = files.reduce((sum, file) => sum + file.size, 0);
  const errorBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (fileError) errorBox.current?.scrollIntoView({ block: "nearest" });
  }, [fileError]);
  function choose(added: File[]) {
    if (!writable || action.pending || !added.length) return;
    const next = [...files, ...added];
    action.reset();
    const total = next.reduce((sum, f) => sum + f.size, 0);
    if (next.length > maxUploadFiles)
      return setFileError(
        "本次共 " + next.length + " 个文件，最多可添加 " + maxUploadFiles + " 个。",
      );
    if (total > maxUploadBytes)
      return setFileError(
        "附件合计 " +
          formatFileSize(total) +
          "，超过 100 MB 上限 " +
          formatFileSize(total - maxUploadBytes) +
          "。请分批发送或压缩后重试。",
      );
    if (next.some((f) => !f.size)) return setFileError("无法上传空文件。");
    setFiles(next);
    composer.current?.focus();
    setFileError("");
  }
  const receiveFiles = useEffectEvent((transfer: DataTransfer) => {
    if (!writable || action.pending) return;
    if (Array.from(transfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
      setFileError("请先将文件夹压缩为 ZIP 再上传");
      return;
    }
    const added = transfer.files.length
      ? Array.from(transfer.files)
      : Array.from(transfer.items).flatMap((item) => {
          const file = item.getAsFile();
          return file ? [file] : [];
        });
    if (!added.length) {
      setFileError("浏览器未能读取文件，请点击附件选择文件");
      return;
    }
    choose(added);
  });
  useEffect(() => {
    const area = panel.current;
    if (!area) return;
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = writable && !action.pending ? "copy" : "none";
      setDragging(writable && !action.pending);
    };
    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node && area.contains(event.relatedTarget)))
        setDragging(false);
    };
    const drop = (event: DragEvent) => {
      setDragging(false);
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      receiveFiles(event.dataTransfer);
    };
    const paste = (event: ClipboardEvent) => {
      if (!event.clipboardData?.types.includes("Files") || event.defaultPrevented) return;
      if (event.target !== document.body && !area.contains(event.target as Node)) return;
      if (
        event.target instanceof HTMLInputElement ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      )
        return;
      event.preventDefault();
      receiveFiles(event.clipboardData);
    };
    area.addEventListener("dragenter", over);
    area.addEventListener("dragover", over);
    area.addEventListener("dragleave", leave);
    area.addEventListener("drop", drop);
    document.addEventListener("paste", paste);
    return () => {
      area.removeEventListener("dragenter", over);
      area.removeEventListener("dragover", over);
      area.removeEventListener("dragleave", leave);
      area.removeEventListener("drop", drop);
      document.removeEventListener("paste", paste);
    };
  }, [panel, writable, action.pending]);
  const tools = useResource(
    useCallback(() => api.tools(), [api]),
    undefined,
    {
      scope: api,
      key: "tools",
    },
  );
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writable || !sourceId || !targetGroup || action.pending || !hasContent || !user.trim())
      return;
    activateDraft();
    const result = await action.execute(
      async () =>
        api.simulate({
          connectorId: sourceId,
          userId: user.trim(),
          nickname: nickname.trim() || user.trim(),
          conversationId: targetGroup,
          text: text.trim() || "请查看附件",
          ...(files.length ? { uploads: await Promise.all(files.map(encodeUpload)) } : {}),
          mentionBot: mention,
          ...(quote ? { quoteMessageId: quote.externalId } : {}),
        }),
      "消息已提交，等待连接器入站。",
    );
    if (result.ok) {
      setFiles([]);
      setText("");
      setQuote(null);
      onSent();
      composer.current?.focus();
    }
  }
  return (
    <form className="workbench-composer" onSubmit={(event) => void send(event)}>
      {dragging && (
        <div className="composer-drop" role="status">
          <Paperclip aria-hidden="true" />
          松开以添加附件
        </div>
      )}
      {quote && (
        <Alert
          title={`引用 ${quote.sender}`}
          action={
            <Button variant="ghost" iconOnly aria-label="取消引用" onClick={() => setQuote(null)}>
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </Button>
          }
        >
          {quote.text.slice(0, 120)}
        </Alert>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="选择附件"
        onChange={(event) => {
          choose(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      {files.length > 0 && (
        <div className="composer-files" aria-label="待发送附件" role="list" aria-live="polite">
          {files.map((file, index) => (
            <div className="composer-file" role="listitem" key={index}>
              <FilePreview file={file} />
              <span className="composer-file-name" title={file.name}>
                {file.name}
              </span>
              <span className="caption numeric">{formatFileSize(file.size)}</span>
              <Button
                variant="ghost"
                iconOnly
                disabled={action.pending}
                aria-label={"移除 " + file.name}
                title="移除附件"
                onClick={() => {
                  setFiles(files.filter((_, i) => i !== index));
                  setFileError("");
                  action.reset();
                }}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <span className="caption">
          {action.pending ? "正在发送" : "待发送"} · {files.length}/{maxUploadFiles} ·{" "}
          {formatFileSize(totalSize)} / 100 MB · {formatFileSize(maxInlineImageBytes)}{" "}
          以内图片直传，其他文件存入沙箱
        </span>
      )}
      {(files.length > 0 || !!quote?.attachments?.length) &&
        !mention &&
        !quote?.self &&
        !text.trim().startsWith("/ask ") && (
          <span role="status" className="caption">
            未勾选 @ Agent，本条只会归档。要让 Agent 处理附件，请勾选下方的 @ Agent。
          </span>
        )}
      {fileError && (
        <div ref={errorBox}>
          <Alert
            tone="danger"
            title="附件未添加，已暂停发送"
            action={
              <Button
                variant="ghost"
                onClick={() => {
                  setFileError("");
                  composer.current?.focus();
                }}
              >
                忽略并继续
              </Button>
            }
          >
            {fileError}
          </Alert>
        </div>
      )}
      <textarea
        aria-label="输入消息"
        className="ui-input ui-textarea"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          action.reset();
        }}
        required={!files.length}
        maxLength={8000}
        rows={3}
        disabled={action.pending || !writable}
        placeholder={
          writable
            ? emptyDraft
              ? "输入第一条消息，可拖入或粘贴文件"
              : "输入消息，或拖入、粘贴文件"
            : "等待连接器入站消息"
        }
        ref={composer}
      />
      <div className="composer-options">
        <Button
          variant="ghost"
          aria-label="添加附件"
          title="添加附件（最多 4 个，合计 100 MB）"
          disabled={!writable || action.pending}
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={16} aria-hidden="true" />
          附件
        </Button>
        <Checkbox
          label="@ Agent"
          checked={mention}
          onChange={(event) => setMention(event.target.checked)}
        />
        <details className="composer-tools">
          <summary>
            <Wrench size={14} strokeWidth={1.75} aria-hidden="true" />
            {tools.data?.length ?? 0} 个工具
          </summary>
          <div className="composer-tool-list">
            {tools.data?.map((tool) => (
              <div key={tool.name}>
                <code>{tool.name}</code>
                <p>{tool.description}</p>
              </div>
            ))}
            {tools.error && <LoadError message={tools.error} retry={tools.refresh} />}
          </div>
        </details>
        <details className="composer-identity">
          <summary>身份 · {nickname.trim() || user.trim() || "未填写"}</summary>
          <div className="composer-identity-panel">
            <Input
              label="测试发言人 ID"
              value={user}
              onChange={(event) => setUser(event.target.value)}
              maxLength={100}
              required
              description="仅用于 mock 连接器入站，不改变平台身份映射。"
            />
            <Input
              label="显示昵称"
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              maxLength={100}
            />
            <Button shape="rounded" onClick={() => (window.location.hash = "identities")}>
              管理平台角色
            </Button>
          </div>
        </details>
        {text.length > 0 && <span className="caption numeric">{number(text.length)} / 8,000</span>}
        <Button
          type="submit"
          variant="primary"
          loading={action.pending}
          disabled={!writable || !hasContent || !user.trim()}
        >
          <Send size={15} strokeWidth={1.75} aria-hidden="true" />
          {action.pending ? "发送中" : "发送"}
        </Button>
      </div>
      <ActionFeedback error={action.error} success={null} />
      {!writable && (
        <p className="caption">
          {selectionKey ? "当前会话为只读模式。" : "选择或新建会话后可输入消息。"}
        </p>
      )}
    </form>
  );
}
