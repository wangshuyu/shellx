import { XshellImport } from "./XshellImport";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Folder,
  Pencil,
  Play,
  Search,
  Server,
  Trash2,
} from "lucide-react";
import type { GroupAction } from "./GroupManager";
import { NewSessionMenu } from "./SessionSubmenu";
import { DEFAULT_GROUP, folderLabel } from "../sessionFolders";
import type { SessionConfig } from "../types";

interface Props {
  visible: boolean;
  sessions: SessionConfig[];
  showOnStartup: boolean;
  onToggleShowOnStartup: (val: boolean) => void;
  onConnect: (session: SessionConfig) => void;
  groups: string[];
  onManageGroups: (action: GroupAction) => void;
  onImport: (items: SessionConfig[]) => Promise<void>;
  onAdd: (group?: string) => void;
  onEdit: (session: SessionConfig) => void;
  onDuplicate: (session: SessionConfig) => void;
  onDelete: (session: SessionConfig) => void;
}

type SortKey = "name" | "host" | "username" | "protocol" | "port" | "group";

function protocolLabel(s: SessionConfig): string {
  if (s.protocol === "jumpserver") return "JumpServer";
  if (s.protocol === "ftp") return "FTP";
  return s.defaultMode === "sftp" ? "SFTP" : "SSH";
}

export function SessionManagerPane({
  visible,
  sessions,
  showOnStartup,
  onToggleShowOnStartup,
  onConnect,
  groups,
  onManageGroups,
  onImport,
  onAdd,
  onEdit,
  onDuplicate,
  onDelete,
}: Props) {
  const [selectedGroup, setSelectedGroup] = useState<string>("");
  const activeFolder = useRef<HTMLButtonElement>(null);
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(sessions[0]?.id ?? null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  useEffect(() => {
    if (selectedGroup && !groups.includes(selectedGroup)) setSelectedGroup("");
  }, [groups, selectedGroup]);

  useEffect(() => {
    if (visible) activeFolder.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [visible, selectedGroup, groups]);

  const matches = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return sessions.filter((s) => {
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q) ||
        folderLabel(s.group).toLowerCase().includes(q)
      );
    });
  }, [sessions, keyword]);

  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const s of matches) {
      const group = s.group.trim() || DEFAULT_GROUP;
      result.set(group, (result.get(group) ?? 0) + 1);
    }
    return result;
  }, [matches]);

  const rows = useMemo(() => {
    const filtered = matches.filter((s) => !selectedGroup || (s.group.trim() || DEFAULT_GROUP) === selectedGroup);
    const mult = sortDir === "asc" ? 1 : -1;
    return filtered.sort((a, b) => {
      if (sortKey === "port") return (a.port - b.port) * mult;
      if (sortKey === "protocol") {
        return protocolLabel(a).localeCompare(protocolLabel(b)) * mult;
      }
      if (sortKey === "group") return folderLabel(a.group).localeCompare(folderLabel(b.group)) * mult;
      return a[sortKey].toLowerCase().localeCompare(b[sortKey].toLowerCase()) * mult;
    });
  }, [matches, selectedGroup, sortKey, sortDir]);

  const selected = useMemo(
    () => rows.find((r) => r.id === selectedId) ?? null,
    [rows, selectedId],
  );

  const openMenu = (event: MouseEvent, id: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    setSelectedId(id);
    setMenu({ x: event.clientX, y: event.clientY });
  };

  useLayoutEffect(() => {
    if (!menu) return;
    const element = menuRef.current;
    if (!visible || !element) {
      setMenu(null);
      return;
    }
    element.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - element.offsetWidth)) + "px";
    element.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - element.offsetHeight)) + "px";
    const close = () => setMenu(null);
    const outside = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menu, visible]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return null;
    return sortDir === "asc" ? <ChevronUp size={13} /> : <ChevronDown size={13} />;
  };

  if (!visible) return null;

  return (
    <div className="manager-page">
      <div className="manager-toolbar">
        <div
          className="manager-folders"
          role="group"
          aria-label="按文件夹筛选"
          onWheel={(e) => {
            if (!e.deltaX && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {["", ...groups].map((group) => {
            const label = group ? folderLabel(group) : "所有会话";
            return (
              <button
                key={group}
                ref={selectedGroup === group ? activeFolder : null}
                aria-pressed={selectedGroup === group}
                title={label}
                onClick={() => setSelectedGroup(group)}
              >
                <Folder size={13} />
                <span>{label}</span>
                ({group ? counts.get(group) ?? 0 : matches.length})
              </button>
            );
          })}
        </div>
        <div className="manager-search">
          <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索名称 / 主机 / 用户名 / 文件夹"
          />
        </div>
      </div>

      <div
        className="manager-page-table-wrap"
        onContextMenu={(event) => openMenu(event, null)}
        onScroll={() => setMenu(null)}
      >
        <table className="sftp-table">
          <thead>
            <tr>
              <th style={{ width: "24%" }} onClick={() => toggleSort("name")}>
                <span className="th-inner">
                  名称 {renderSortIcon("name")}
                </span>
              </th>
              <th style={{ width: "26%" }} onClick={() => toggleSort("host")}>
                <span className="th-inner">
                  主机 {renderSortIcon("host")}
                </span>
              </th>
              <th style={{ width: "16%" }} onClick={() => toggleSort("username")}>
                <span className="th-inner">
                  用户名 {renderSortIcon("username")}
                </span>
              </th>
              <th style={{ width: "10%" }} onClick={() => toggleSort("protocol")}>
                <span className="th-inner">
                  协议 {renderSortIcon("protocol")}
                </span>
              </th>
              <th style={{ width: "9%" }} onClick={() => toggleSort("port")}>
                <span className="th-inner">
                  端口 {renderSortIcon("port")}
                </span>
              </th>
              <th style={{ width: "15%" }} onClick={() => toggleSort("group")}>
                <span className="th-inner">
                  文件夹 {renderSortIcon("group")}
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  style={{ textAlign: "center", padding: 36, color: "var(--text-muted)" }}
                >
                  暂无匹配的会话，右键选择「新建 → 新对话」
                </td>
              </tr>
            ) : (
              rows.map((s) => {
                const proto = protocolLabel(s);
                return (
                  <tr
                    key={s.id}
                    className={selected?.id === s.id ? "selected" : ""}
                    onClick={() => setSelectedId(s.id)}
                    onDoubleClick={() => onConnect(s)}
                    onContextMenu={(event) => openMenu(event, s.id)}
                  >
                    <td>
                      <div className="sftp-name-cell">
                        <Server
                          size={14}
                          style={{
                            color: s.protocol === "ftp" ? "#f59e0b" : "var(--accent)",
                            flexShrink: 0,
                          }}
                        />
                        <span className="sftp-name-text">{s.name}</span>
                      </div>
                    </td>
                    <td style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{s.host}</td>
                    <td>{s.username}</td>
                    <td>
                      <span className={`proto-badge proto-${proto.toLowerCase()}`}>{proto}</span>
                    </td>
                    <td style={{ fontVariantNumeric: "tabular-nums" }}>{s.port}</td>
                    <td style={{ color: "var(--text-secondary)" }}>{folderLabel(s.group)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {menu && (
        <div
          className="ctx-menu"
          ref={menuRef}
          onClick={() => setMenu(null)}
          onContextMenu={(event) => event.preventDefault()}
        >
          <NewSessionMenu
            onFolder={() => onManageGroups({ kind: "create" })}
            onSession={() => onAdd(selectedGroup || selected?.group.trim() || undefined)}
          />
          <button className="ctx-item" onClick={() => onManageGroups({ kind: "add" })}>
            <Folder size={13} /> 文件夹管理
          </button>
          {selected && (
            <>
              <button className="ctx-item" onClick={() => onConnect(selected)}>
                <Play size={13} /> 连接
              </button>
              <button className="ctx-item" onClick={() => onDuplicate(selected)}>
                <Copy size={13} /> 复制
              </button>
              <button className="ctx-item" onClick={() => onEdit(selected)}>
                <Pencil size={13} /> 属性
              </button>
              <div className="ctx-sep" />
              <button className="ctx-item danger" onClick={() => onDelete(selected)}>
                <Trash2 size={13} /> 删除
              </button>
            </>
          )}
        </div>
      )}

      <div className="manager-page-footer">
        <label className="startup-check">
          <input
            type="checkbox"
            checked={showOnStartup}
            onChange={(e) => onToggleShowOnStartup(e.target.checked)}
          />
          启动时打开会话管理标签页
        </label>
        <XshellImport sessions={sessions} onImport={onImport} />
        <span className="manager-page-hint">双击连接，右键新建或管理会话</span>
      </div>
    </div>
  );
}
