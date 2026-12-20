import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Input } from "../../components/ui/Fields.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Select } from "../../components/ui/Select.js";

import type { Conversations } from "./useConversations.js";
export function ConversationDialogs({
  creating,
  setCreating,
  newGroup,
  setNewGroup,
  newConnectorId,
  setNewConnectorId,
  renameTarget,
  setRenameTarget,
  renameValue,
  setRenameValue,
  deleteTarget,
  setDeleteTarget,
  batchDeleteTarget,
  setBatchDeleteTarget,
  renaming,
  deletion,
  mockOptions,
  canCreate,
  selectedMockOnline,
  createDraft,
  renameConversation,
  deleteConversation,
  deleteBatchConversations,
}: Conversations["dialogs"]) {
  return (
    <>
      {" "}
      {creating && (
        <Dialog
          open
          onClose={() => setCreating(false)}
          title="新建测试会话"
          description="发送第一条消息后，会话由 mock 连接器入站并持久化。"
        >
          <form className="compact-stack" onSubmit={createDraft}>
            <Input
              label="测试会话标识"
              data-dialog-initial-focus
              value={newGroup}
              onChange={(event) => setNewGroup(event.target.value)}
              maxLength={100}
              required
              placeholder="例如：工具循环验证"
            />
            <Select
              label="Mock 连接器"
              options={mockOptions}
              value={selectedMockOnline ? newConnectorId : ""}
              onValueChange={setNewConnectorId}
              disabled={!canCreate}
              placeholder={canCreate ? "请选择在线连接器" : "没有在线的 Mock 连接器"}
              {...(newConnectorId && !selectedMockOnline ? { error: "所选连接器已离线" } : {})}
            />
            <div className="form-actions">
              <Button onClick={() => setCreating(false)}>取消</Button>
              <Button
                variant="primary"
                type="submit"
                disabled={!selectedMockOnline || !newGroup.trim()}
              >
                进入会话
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {renameTarget && (
        <Dialog
          open
          busy={renaming.pending}
          onClose={() => setRenameTarget(null)}
          title="重命名会话"
          description="修改当前会话在控制台中的显示名称。"
        >
          <form className="compact-stack" onSubmit={(event) => void renameConversation(event)}>
            <Input
              label="会话名称"
              data-dialog-initial-focus
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              maxLength={100}
              required
            />
            <ActionFeedback error={renaming.error} success={null} />
            <div className="form-actions">
              <Button onClick={() => setRenameTarget(null)} disabled={renaming.pending}>
                取消
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={renaming.pending}
                disabled={!renameValue.trim()}
              >
                保存名称
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {deleteTarget && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setDeleteTarget(null)}
          title={
            "id" in deleteTarget && deleteTarget.platform !== "mock"
              ? "删除外部会话本地数据？"
              : "删除会话？"
          }
          description={
            "id" in deleteTarget
              ? deleteTarget.platform !== "mock"
                ? `将永久删除「${deleteTarget.name}」在本平台的本地归档消息、执行记录、研究落盘索引和记忆，无法撤销；外部连接器上游历史不受影响。`
                : `将永久删除「${deleteTarget.name}」在本平台的消息、执行记录、研究落盘索引和记忆，无法撤销。`
              : `将移除尚未发送消息的草稿「${deleteTarget.externalId}」。`
          }
        >
          <div className="compact-stack">
            <ActionFeedback error={deletion.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={deletion.pending}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={deletion.pending}
                onClick={() => void deleteConversation()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
      {batchDeleteTarget && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setBatchDeleteTarget(null)}
          title={`删除${batchDeleteTarget.label}？`}
          description="将永久删除所选会话在本平台的本地归档消息、执行记录、研究落盘索引和记忆（外部连接器上游历史不受影响；正在处理中的会话会自动跳过）。"
        >
          <div className="compact-stack">
            <ActionFeedback error={deletion.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={deletion.pending}
                onClick={() => setBatchDeleteTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={deletion.pending}
                onClick={() => void deleteBatchConversations()}
              >
                确认批量删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
