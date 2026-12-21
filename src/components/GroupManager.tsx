import { ask } from "@tauri-apps/plugin-dialog";
import { DEFAULT_GROUP, folderLabel } from "../sessionFolders";
import { useRef, useState } from "react";
import { Folder, X } from "lucide-react";
import type { SessionConfig } from "../types";

type EditAction = { kind: "add" } | { kind: "rename"; group: string };
export type GroupManagerAction = EditAction | { kind: "create" };
export type GroupAction = GroupManagerAction | { kind: "delete"; group: string };

export function confirmDeleteGroup(group: string, sessionCount: number): Promise<boolean> {
  const extra = sessionCount > 0
    ? `\n其中 ${sessionCount} 个会话将移至默认文件夹，所有会话都会保留。`
    : "";
  return ask(`确认删除文件夹「${folderLabel(group)}」？${extra}`, {
    title: "确认删除",
    kind: "warning",
    okLabel: "删除",
    cancelLabel: "取消",
  });
}

interface Props {
  initial: GroupManagerAction;
  groups: string[];
  sessions: SessionConfig[];
  onChange: (oldName: string | null, newName: string | null) => Promise<void>;
  onClose: () => void;
}

export function GroupManager({ initial, groups, sessions, onChange, onClose }: Props) {
  const createOnly = initial.kind === "create";
  const title = createOnly ? "新建文件夹" : "文件夹管理";
  const [action, setAction] = useState<EditAction>(initial.kind === "create" ? { kind: "add" } : initial);
  const [name, setName] = useState(initial.kind === "rename" ? initial.group : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const group = session.group.trim() || DEFAULT_GROUP;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }

  const start = (next: EditAction) => {
    setError("");
    setAction(next);
    setName(next.kind === "rename" ? next.group : "");
    requestAnimationFrame(() => input.current?.select());
  };

  const save = async () => {
    if (busy) return;
    const oldName = action.kind === "add" ? null : action.group;
    const newName = name.trim();
    if (!newName) return setError("请输入文件夹名称");
    if (newName === "默认文件夹" || groups.includes(newName)) return setError("该文件夹名称已存在");
    setBusy(true);
    try {
      await onChange(oldName, newName);
      if (createOnly) return onClose();
      start({ kind: "add" });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (group: string) => {
    if (busy) return;
    setError("");
    if (!(await confirmDeleteGroup(group, counts.get(group) ?? 0))) return;
    setBusy(true);
    try {
      await onChange(group, null);
      if (action.kind === "rename" && action.group === group) start({ kind: "add" });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onKeyDown={(e) => {
      if (e.key === "Escape" && !busy && !e.nativeEvent.isComposing) onClose();
    }}>
      <div className="modal group-manager" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-header">
          {title}
          <button className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          {action.kind === "rename" && <div>重命名「{folderLabel(action.group)}」</div>}
          <div className="group-row">
            <input
              ref={input}
              autoFocus
              disabled={busy}
              placeholder="输入文件夹名称"
              aria-label="文件夹名称"
              value={name}
              onChange={(e) => { setName(e.target.value); setError(""); }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void save();
              }}
            />
            <button className="btn btn-primary" disabled={busy} onClick={save}>
              {action.kind === "add" ? "新建文件夹" : "保存"}
            </button>
            {action.kind === "rename" && (
              <button className="btn" disabled={busy} onClick={() => start({ kind: "add" })}>取消</button>
            )}
          </div>
          {error && <div role="alert" style={{ color: "var(--danger)" }}>{error}</div>}
          {!createOnly && (
            <div className="group-list">
              {groups.map((group) => (
                <div className="group-row" key={group}>
                  <Folder size={14} />
                  <span title={folderLabel(group)}>{folderLabel(group)}</span>
                  <small>{counts.get(group) ?? 0} 个会话</small>
                  {group !== DEFAULT_GROUP && (
                    <>
                      <button className="btn btn-sm" disabled={busy} onClick={() => start({ kind: "rename", group })}>重命名</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void remove(group)}>删除</button>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
