import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import type { SessionConfig } from "../types";

interface Props {
  width: number;
  sessions: SessionConfig[];
  customGroups: string[];
  onConnect: (session: SessionConfig) => void;
  onConnectNewTab: (session: SessionConfig) => void;
  onEdit: (session: SessionConfig) => void;
  onRename: (session: SessionConfig, newName: string) => Promise<void>;
  onDuplicate: (session: SessionConfig) => void;
  onDelete: (session: SessionConfig) => void;
  onAddGroup: (name: string) => void;
  onDeleteGroup: (group: string) => void;
  onAddSession: (group?: string) => void;
}

type SidebarMenu =
  | { kind: "session"; x: number; y: number; session: SessionConfig }
  | { kind: "group"; x: number; y: number; group: string; count: number }
  | { kind: "blank"; x: number; y: number };

export function SessionSidebar({
  width,
  sessions,
  customGroups,
  onConnect,
  onConnectNewTab,
  onEdit,
  onRename,
  onDuplicate,
  onDelete,
  onAddGroup,
  onDeleteGroup,
  onAddSession,
}: Props) {
  const [keyword, setKeyword] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  const [renaming, setRenaming] = useState<{ session: SessionConfig; value: string } | null>(null);
  const [creatingGroup, setCreatingGroup] = useState<string | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const grouped = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const map = new Map<string, SessionConfig[]>();
    for (const rawGroup of customGroups) {
      const group = rawGroup.trim();
      if (!group) continue;
      if (q && !group.toLowerCase().includes(q)) continue;
      if (!map.has(group)) map.set(group, []);
    }
    for (const s of sessions) {
      if (
        q &&
        !s.name.toLowerCase().includes(q) &&
        !s.host.toLowerCase().includes(q) &&
        !s.group.toLowerCase().includes(q)
      ) {
        continue;
      }
      const group = s.group.trim() || "默认分组";
      const list = map.get(group) ?? [];
      list.push(s);
      map.set(group, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [sessions, customGroups, keyword]);

  const submitNewGroup = () => {
    if (creatingGroup === null) return;
    const next = creatingGroup.trim();
    setCreatingGroup(null);
    if (!next) return;
    onAddGroup(next);
    setCollapsed((prev) => ({ ...prev, [next]: false }));
  };

  const renderNewSubmenu = (targetGroup?: string) => (
    <div className="ctx-sub">
      <div className="ctx-item">
        <span className="ctx-item-label">
          <Plus size={13} />
          新建
        </span>
        <ChevronRight size={13} style={{ color: "var(--text-muted)" }} />
      </div>
      <div className="ctx-submenu">
        <button
          className="ctx-item"
          onClick={() => {
            setMenu(null);
            setCreatingGroup("");
          }}
        >
          <FolderPlus size={13} />
          文件夹
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            setMenu(null);
            onAddSession(targetGroup);
          }}
        >
          <Server size={13} />
          新会话
        </button>
      </div>
    </div>
  );

  const toggleGroup = (group: string) => {
    setCollapsed((prev) => ({ ...prev, [group]: !prev[group] }));
  };

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-search">
        <input
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="搜索名称 / IP / 分组..."
        />
      </div>

      <div
        className="sidebar-tree"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ kind: "blank", x: e.clientX, y: e.clientY });
        }}
      >
        {grouped.length === 0 ? (
          <div style={{ padding: "20px 10px", textAlign: "center", color: "var(--text-muted)" }}>
            {sessions.length === 0 ? "暂无会话，右键可新增目录或点击「新建」" : "无匹配结果"}
          </div>
        ) : (
          grouped.map(([group, items]) => {
            const isCollapsed = !!collapsed[group];
            return (
              <div key={group} style={{ marginBottom: 4 }}>
                <div
                  className="group-header"
                  onClick={() => toggleGroup(group)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ kind: "group", x: e.clientX, y: e.clientY, group, count: items.length });
                  }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <Folder size={14} />
                  <span>{group}</span>
                  <span className="group-count">{items.length}</span>
                </div>

                {!isCollapsed &&
                  items.map((item) => (
                    <div
                      key={item.id}
                      className="session-item"
                      onDoubleClick={() => onConnect(item)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setMenu({ kind: "session", x: e.clientX, y: e.clientY, session: item });
                      }}
                      title={`双击连接 ${item.username}@${item.host}:${item.port}，右键管理`}
                    >
                      <Server
                        size={14}
                        style={{
                          color: item.protocol === "ftp" ? "#f59e0b" : "var(--accent)",
                          flexShrink: 0,
                        }}
                      />
                      <div className="session-meta">
                        <div className="session-name">
                          {item.name}
                          {item.protocol === "ftp" && (
                            <span
                              style={{
                                marginLeft: 6,
                                fontSize: 10,
                                padding: "1px 4px",
                                borderRadius: 3,
                                background: "rgba(245, 158, 11, 0.18)",
                                color: "#fbbf24",
                              }}
                            >
                              FTP
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
              </div>
            );
          })
        )}
      </div>

      {menu && (
        <div
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {menu.kind === "session" && (
            <>
              <button
                className="ctx-item"
                style={{ fontWeight: 600 }}
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  onConnect(target);
                }}
              >
                <Play size={13} />
                连接 / 切换
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  onConnectNewTab(target);
                }}
              >
                <ExternalLink size={13} />
                新窗口打开
              </button>
              <div className="ctx-sep" />
              {renderNewSubmenu(menu.session.group.trim() || "默认分组")}
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  setRenaming({ session: target, value: target.name });
                }}
              >
                <Pencil size={13} />
                重命名
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  onDuplicate(target);
                }}
              >
                <Copy size={13} />
                复制
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  onEdit(target);
                }}
              >
                <Pencil size={13} />
                属性
              </button>
            </>
          )}

          {menu.kind === "group" && renderNewSubmenu(menu.group)}

          {menu.kind === "blank" && renderNewSubmenu()}

          <div className="ctx-sep" />
          <button
            className="ctx-item"
            onClick={() => {
              setMenu(null);
              api.openAppDir().catch(console.error);
            }}
          >
            <FolderOpen size={13} />
            在资源管理器中打开
          </button>

          {menu.kind === "session" && (
            <>
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  onDelete(target);
                }}
              >
                <Trash2 size={13} />
                删除
              </button>
            </>
          )}

          {menu.kind === "group" && menu.count === 0 && (
            <>
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  const group = menu.group;
                  setMenu(null);
                  onDeleteGroup(group);
                }}
              >
                <Trash2 size={13} />
                删除空目录
              </button>
            </>
          )}
        </div>
      )}

      {creatingGroup !== null && (
        <div className="modal-backdrop">
          <div className="modal" style={{ width: 400 }}>
            <div className="modal-header">
              <span>新增目录</span>
            </div>
            <div className="modal-body">
              <input
                value={creatingGroup}
                onChange={(e) => setCreatingGroup(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setCreatingGroup(null);
                  } else if (e.key === "Enter") {
                    submitNewGroup();
                  }
                }}
                placeholder="请输入目录名称"
                autoFocus
              />
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setCreatingGroup(null)}>
                取消
              </button>
              <button className="btn btn-primary" onClick={submitNewGroup}>
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {renaming && (
        <div className="modal-backdrop">
          <div className="modal" style={{ width: 400 }}>
            <div className="modal-header">
              <span>重命名会话</span>
            </div>
            <div className="modal-body">
              <input
                value={renaming.value}
                onChange={(e) => setRenaming({ ...renaming, value: e.target.value })}
                onKeyDown={async (e) => {
                  if (e.key === "Escape") {
                    setRenaming(null);
                  } else if (e.key === "Enter") {
                    const next = renaming.value.trim();
                    const target = renaming.session;
                    setRenaming(null);
                    if (next && next !== target.name) {
                      await onRename(target, next);
                    }
                  }
                }}
                autoFocus
              />
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setRenaming(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  const next = renaming.value.trim();
                  const target = renaming.session;
                  setRenaming(null);
                  if (next && next !== target.name) {
                    await onRename(target, next);
                  }
                }}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
