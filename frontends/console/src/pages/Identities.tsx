import { useCallback, useMemo, useState } from "react";
import type { ApiClient } from "@agent-platform/api-contracts";
import { Link2, MessageSquare, RefreshCw, Shield } from "lucide-react";
import { ActionFeedback, PageHeader } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Badge } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { number } from "../lib/format.js";
import { AccountMappingTab } from "./identities/AccountMappingTab.js";
import { GroupsTab } from "./identities/GroupsTab.js";
import { PlatformUsersTab } from "./identities/PlatformUsersTab.js";
import { partitionUsersByUniqueness } from "./identities/identity-model.js";

type IdentitiesTab = "mapping" | "users" | "groups";

export function Identities({ api }: { api: ApiClient }) {
  const [tab, setTab] = useState<IdentitiesTab>("mapping");
  const usersRes = useResource(
    useCallback(() => api.users(), [api]),
    undefined,
    { scope: api, key: "platform:users" },
  );
  const mergesRes = useResource(
    useCallback(() => api.userMerges(), [api]),
    undefined,
    { scope: api, key: "platform:user-merges" },
  );
  const groupsRes = useResource(
    useCallback(() => api.groups(), [api]),
    undefined,
    { scope: api, key: "platform:groups" },
  );
  const [notice, setNotice] = useState("");

  const users = usersRes.data ?? [];
  const { primaryUsers, secondaryUsers, primaryByName } = useMemo(
    () => partitionUsersByUniqueness(users),
    [users],
  );
  const conflictCount = useMemo(
    () => secondaryUsers.reduce((sum, u) => sum + u.accounts.length, 0),
    [secondaryUsers],
  );

  const refreshAll = () => {
    usersRes.refresh();
    mergesRes.refresh();
    groupsRes.refresh();
  };

  return (
    <>
      <PageHeader
        title="用户与群管理"
        description="分离外部账号冲突映射、平台用户身份组权限与群聊管理，确保平台消费唯一规范身份。"
        action={
          <Button variant="ghost" onClick={refreshAll}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新
          </Button>
        }
      />
      <div className="stack">
        <ActionFeedback error={null} success={notice || null} />
        <div className="memory-tabs" role="tablist" aria-label="用户与群管理分区">
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "mapping"}
            onClick={() => {
              setTab("mapping");
              setNotice("");
            }}
          >
            <Link2 size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>用户映射</span>
            {conflictCount > 0 ? (
              <Badge tone="warning">
                <span className="numeric">{number(conflictCount)}</span>
              </Badge>
            ) : (
              <span className="caption numeric">0</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "users"}
            onClick={() => {
              setTab("users");
              setNotice("");
            }}
          >
            <Shield size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>平台用户管理</span>
            <span className="caption numeric">{number(primaryUsers.length)}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "groups"}
            onClick={() => {
              setTab("groups");
              setNotice("");
            }}
          >
            <MessageSquare size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>群聊与会话</span>
            <span className="caption numeric">{number(groupsRes.data?.length ?? 0)}</span>
          </button>
        </div>

        {tab === "mapping" ? (
          <AccountMappingTab
            api={api}
            resource={usersRes}
            primaryUsers={primaryUsers}
            secondaryUsers={secondaryUsers}
            primaryByName={primaryByName}
            merges={mergesRes.data ?? []}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        ) : tab === "users" ? (
          <PlatformUsersTab
            api={api}
            resource={usersRes}
            primaryUsers={primaryUsers}
            conflictCount={conflictCount}
            onGoMapping={() => setTab("mapping")}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        ) : (
          <GroupsTab
            api={api}
            resource={groupsRes}
            users={primaryUsers}
            allUsers={users}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        )}
      </div>
    </>
  );
}
