import { useCallback, useMemo, useState } from "react";
import type { ApiClient, MemorySubjectSummaryView } from "@agent-platform/api-contracts";
import { BookOpen, MessageSquare, RefreshCw, Sparkles, Trash2, Users } from "lucide-react";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { number } from "../lib/format.js";
import type { ViewMode } from "./memory/memory-helpers.js";
import { MemoryPanel } from "./memory/MemoryPanel.js";

export function Memory({ api }: { api: ApiClient }) {
  const [viewMode, setViewMode] = useState<ViewMode>("users");
  const conversations = useResource(
    useCallback(() => api.groups(), [api]),
    undefined,
    { scope: api, key: "memory:groups" },
  );
  const subjects = useResource(
    useCallback(() => api.memorySubjects(), [api]),
    undefined,
    { scope: api, key: "memory:subjects" },
  );
  const migrationStatus = useResource(
    useCallback(() => api.memoryMigrationStatus(), [api]),
    undefined,
    { scope: api, key: "memory:migration" },
  );
  const [selectedConversation, setSelectedConversation] = useState("");
  const [selectedSubject, setSelectedSubject] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [clearScopeTarget, setClearScopeTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [scopeNotice, setScopeNotice] = useState("");
  const clearingScope = useAction();
  const migrating = useAction();

  const convItems = useMemo(
    () =>
      (conversations.data ?? []).map((g) => ({
        id: g.conversationKey,
        name: g.name,
        kind: g.kind,
        activeMemoryCount: g.activeMemoryCount,
      })),
    [conversations.data],
  );
  const subjectItems = subjects.data ?? [];
  const currentConv =
    convItems.find((item) => item.id === selectedConversation) ?? convItems[0] ?? null;
  const currentSubject =
    subjectItems.find((item) => item.id === selectedSubject) ?? subjectItems[0] ?? null;
  const legacyCount = migrationStatus.data?.legacyCount ?? 0;

  const refresh = () => {
    conversations.refresh();
    subjects.refresh();
    migrationStatus.refresh();
    setRefreshTick((value) => value + 1);
  };

  async function confirmClearScope() {
    if (!clearScopeTarget) return;
    const target = clearScopeTarget;
    const result = await clearingScope.execute(async () => {
      const res = await api.clearMemories(target.id);
      return res.deletedCount;
    }, `已清空会话「${target.name}」的记忆`);
    if (!result.ok) return;
    setClearScopeTarget(null);
    setScopeNotice(
      result.value > 0
        ? `已清空会话「${target.name}」的全部 ${number(result.value)} 条记忆`
        : `会话「${target.name}」当前没有记忆可清空`,
    );
    refresh();
  }

  async function handleMigrateLegacy() {
    const result = await migrating.execute(() => api.migrateLegacyMemories(), "已完成旧记忆迁移");
    if (!result.ok) return;
    setScopeNotice(
      result.value.migratedCount > 0
        ? `已将 ${number(result.value.migratedCount)} 条遗留记忆一键迁移至最新三档时效与渐进结构`
        : "没有需要迁移的遗留记忆",
    );
    refresh();
  }

  const busy = conversations.loading || subjects.loading;
  const hasAnyData = viewMode === "users" ? Boolean(currentSubject) : Boolean(currentConv);

  return (
    <>
      <PageHeader
        title="记忆"
        action={
          <Button variant="ghost" onClick={refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新记忆
          </Button>
        }
      />
      <div className="stack" aria-busy={busy}>
        <ActionFeedback error={migrating.error} success={scopeNotice || null} />
        {legacyCount > 0 && (
          <div className="memory-migration-banner" role="region" aria-label="旧记忆迁移提示">
            <div className="inline-heading">
              <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="word-wrap">
                检测到 <strong className="numeric">{number(legacyCount)}</strong>{" "}
                条遗留记忆尚未升级到最新「三档时间权重 + 渐进加载 + 作用域」结构
              </span>
            </div>
            <Button
              variant="primary"
              loading={migrating.pending}
              onClick={() => void handleMigrateLegacy()}
            >
              一键迁移到最新
            </Button>
          </div>
        )}
        {conversations.error && (
          <LoadError message={conversations.error} retry={conversations.refresh} />
        )}
        {subjects.error && <LoadError message={subjects.error} retry={subjects.refresh} />}
        {!conversations.data && !subjects.data && busy && (
          <Section title="加载记忆索引">
            <div className="surface-body">
              <Skeleton rows={4} />
            </div>
          </Section>
        )}
        {hasAnyData || convItems.length > 0 || subjectItems.length > 0 ? (
          <div className="memory-layout">
            <nav className="surface memory-nav" aria-label="记忆视角与导航">
              <div className="memory-view-switch" role="group" aria-label="切换按用户或按群查看">
                <button
                  type="button"
                  aria-pressed={viewMode === "users"}
                  onClick={() => {
                    setViewMode("users");
                    setScopeNotice("");
                  }}
                >
                  <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                  按用户
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === "conversations"}
                  onClick={() => {
                    setViewMode("conversations");
                    setScopeNotice("");
                  }}
                >
                  <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
                  按群/会话
                </button>
              </div>
              {viewMode === "users" ? (
                <div className="model-group-nav" role="group" aria-label="选择用户">
                  <p className="caption agent-nav-heading">
                    用户列表（{number(subjectItems.length)}）
                  </p>
                  {subjectItems.length === 0 ? (
                    <p className="caption agent-nav-heading">暂无已观测用户</p>
                  ) : (
                    subjectItems.map((item: MemorySubjectSummaryView) => (
                      <Button
                        key={item.id}
                        variant="ghost"
                        shape="rounded"
                        aria-pressed={item.id === currentSubject?.id}
                        onClick={() => {
                          setSelectedSubject(item.id);
                          setScopeNotice("");
                        }}
                      >
                        <span className="agent-nav-identity word-wrap">
                          <span>{item.name}</span>
                          <span className="caption numeric">
                            活跃 {number(item.activeCount)}
                            {item.retiredCount > 0 ? ` · 退役 ${number(item.retiredCount)}` : ""}
                          </span>
                        </span>
                      </Button>
                    ))
                  )}
                </div>
              ) : (
                <div className="model-group-nav" role="group" aria-label="选择会话">
                  <p className="caption agent-nav-heading">
                    群聊 / 会话（{number(convItems.length)}）
                  </p>
                  {convItems.map((item) => {
                    const hasDuplicateName =
                      convItems.filter((other) => other.name === item.name).length > 1;
                    const shortId = item.id.slice(-6);
                    return (
                      <div className="memory-nav-row" key={item.id}>
                        <Button
                          variant="ghost"
                          shape="rounded"
                          aria-pressed={item.id === currentConv?.id}
                          onClick={() => {
                            setSelectedConversation(item.id);
                            setScopeNotice("");
                          }}
                        >
                          <span className="agent-nav-identity word-wrap">
                            <span>{item.name}</span>
                            <span className="caption numeric">
                              {item.kind === "group" ? "群聊" : "私聊"} · 活跃{" "}
                              {number(item.activeMemoryCount)}
                              {hasDuplicateName ? ` · #${shortId}` : ""}
                            </span>
                          </span>
                        </Button>
                        <Button
                          variant="ghost"
                          shape="rounded"
                          iconOnly
                          className="memory-nav-clear workbench-directory-delete"
                          aria-label={`清空会话记忆：${item.name}`}
                          title="清空该会话全部记忆"
                          onClick={() => {
                            clearingScope.reset();
                            setClearScopeTarget({ id: item.id, name: item.name });
                          }}
                        >
                          <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </nav>
            <div className="memory-content stack">
              {viewMode === "users" && currentSubject ? (
                <MemoryPanel
                  key={`user:${currentSubject.id}:${refreshTick}`}
                  api={api}
                  mode="user"
                  targetId={currentSubject.id}
                  targetName={currentSubject.name}
                  conversations={convItems}
                  onMutated={refresh}
                />
              ) : viewMode === "conversations" && currentConv ? (
                <MemoryPanel
                  key={`conv:${currentConv.id}:${refreshTick}`}
                  api={api}
                  mode="conversation"
                  targetId={currentConv.id}
                  targetName={currentConv.name}
                  conversations={convItems}
                  onMutated={refresh}
                  onRequestClearConversation={() => {
                    clearingScope.reset();
                    setClearScopeTarget({ id: currentConv.id, name: currentConv.name });
                  }}
                />
              ) : (
                <Section title={viewMode === "users" ? "用户记忆" : "会话记忆"}>
                  <EmptyState
                    icon={BookOpen}
                    title={viewMode === "users" ? "还没有用户记录" : "还没有会话"}
                    description="先在调试工作台发一条消息，或切换到另一视角查看。"
                  />
                </Section>
              )}
            </div>
          </div>
        ) : (
          conversations.data && (
            <Section title="记忆库">
              <EmptyState
                icon={BookOpen}
                title="还没有会话与记忆"
                description="先在调试工作台发一条消息。"
                action={
                  <a className="ui-button ui-button--secondary" href="#simulator">
                    前往调试工作台
                  </a>
                }
              />
            </Section>
          )
        )}
      </div>
      {clearScopeTarget && (
        <Dialog
          open
          busy={clearingScope.pending}
          onClose={() => setClearScopeTarget(null)}
          title={`清空会话「${clearScopeTarget.name}」的全部记忆？`}
          description="将永久删除该会话范围内的全部用户记忆、群短记忆、群长记忆及其历史版本，同时重置压缩游标，无法撤销。"
        >
          <div className="compact-stack">
            <ActionFeedback error={clearingScope.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={clearingScope.pending}
                onClick={() => setClearScopeTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={clearingScope.pending}
                onClick={() => void confirmClearScope()}
              >
                确认清空
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
