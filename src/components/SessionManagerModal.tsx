import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Folder,
  Pencil,
  Plus,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type { SessionConfig } from "../types";

interface Props {
  sessions: SessionConfig[];
  showOnStartup: boolean;
  onToggleShowOnStartup: (val: boolean) => void;
  onClose: () => void;
  onConnect: (session: SessionConfig) => void;
  onAdd: () => void;
  onEdit: (session: SessionConfig) => void;
  onDuplicate: (session: SessionConfig) => void;
  onDelete: (session: SessionConfig) => void;
}

type SortKey = "name" | "host" | "username" | "protocol" | "port" | "group";

function protocolLabel(s: SessionConfig): string {
  if (s.protocol === "ftp") return "FTP";
  return s.defaultMode === "sftp" ? "SFTP" : "SSH";
}

export function SessionManagerModal({
  sessions,
  showOnStartup,
  onToggleShowOnStartup,
  onClose,
  onConnect,
  onAdd,
  onEdit,
  onDuplicate,
  onDelete,
}: Props) {
  const [selectedGroup, setSelectedGroup] = useState<string>("ALL");
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(sessions[0]?.id ?? null);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      set.add(s.group.trim() || "默认分组");
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [sessions]);

  const rows = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const filtered = sessions.filter((s) => {
      const g = s.group.trim() || "默认分组";
      if (selectedGroup !== "ALL" && g !== selectedGroup) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q) ||
        g.toLowerCase().includes(q)
      );
    });

    const mult = sortDir === "asc" ? 1 : -1;
    return filtered.sort((a, b) => {
      if (sortKey === "port") return (a.port - b.port) * mult;
      if (sortKey === "protocol") {
        return protocolLabel(a).localeCompare(protocolLabel(b)) * mult;
      }
      return a[sortKey].toLowerCase().localeCompare(b[sortKey].toLowerCase()) * mult;
    });
  }, [sessions, selectedGroup, keyword, sortKey, sortDir]);

  const selected = useMemo(
    () => rows.find((r) => r.id === selectedId) ?? null,
    [rows, selectedId],
  );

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

  const handleConnect = (session: SessionConfig) => {
    onConnect(session);
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal manager-modal">
        <div className="modal-header">
          <span>会话管理</span>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>

        {/* Toolbar */}
        <div className="manager-toolbar">
          <div className="manager-tools">
            <button className="btn btn-primary btn-sm" onClick={onAdd}>
              <Plus size={14} />
              新建
            </button>
            <button
              className="btn btn-sm"
              disabled={!selected}
              onClick={() => selected && onDuplicate(selected)}
            >
              <Copy size={13} />
              复制
            </button>
            <button
              className="btn btn-sm"
              disabled={!selected}
              onClick={() => selected && onDelete(selected)}
            >
              <Trash2 size={13} />
              删除
            </button>
            <button
              className="btn btn-sm"
              disabled={!selected}
              onClick={() => selected && onEdit(selected)}
            >
              <Pencil size={13} />
              属性
            </button>
          </div>

          <div className="manager-search">
            <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索名称 / 主机 / 用户名..."
            />
          </div>
        </div>

        {/* Group filter bar */}
        <div className="manager-groups">
          <button
            className={`group-pill ${selectedGroup === "ALL" ? "active" : ""}`}
            onClick={() => setSelectedGroup("ALL")}
          >
            <Folder size={13} />
            所有会话 ({sessions.length})
          </button>
          {groups.map((g) => (
            <button
              key={g}
              className={`group-pill ${selectedGroup === g ? "active" : ""}`}
              onClick={() => setSelectedGroup(g)}
            >
              <Folder size={13} />
              {g}
            </button>
          ))}
        </div>

        {/* Table */}
        <div className="manager-table-wrap">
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
                    分组 {renderSortIcon("group")}
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    style={{ textAlign: "center", padding: 32, color: "var(--text-muted)" }}
                  >
                    暂无匹配的会话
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
                      onDoubleClick={() => handleConnect(s)}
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
                      <td style={{ color: "var(--text-secondary)" }}>{s.group || "默认分组"}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Footer */}
        <div className="modal-footer" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <label className="startup-check">
            <input
              type="checkbox"
              checked={showOnStartup}
              onChange={(e) => onToggleShowOnStartup(e.target.checked)}
            />
            启动时显示此对话框
          </label>
          <div style={{ display: "flex", gap: 10 }}>
            <button
              className="btn btn-primary"
              disabled={!selected}
              onClick={() => selected && handleConnect(selected)}
            >
              连接
            </button>
            <button className="btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
