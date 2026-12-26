import { useJumpDirectory, type JumpControls } from "./JumpDirectory";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  Globe,
  RefreshCw,
  Pencil,
  Play,
  Server,
  Trash2,
} from "lucide-react";
import { compareGroups, DEFAULT_GROUP, folderLabel, type SessionDrop } from "../sessionFolders";
import { NewSessionMenu } from "./SessionSubmenu";
import type { GroupAction } from "./GroupManager";
import { api } from "../api";
import type { SessionConfig } from "../types";

interface Props {
  jump?: JumpControls;
  onAddGateway: (group?: string) => void;
  collapsedGroups: string[];
  onCollapsedChange: (groups: string[]) => void;
  width: number;
  sessions: SessionConfig[];
  groups: string[];
  onConnect: (session: SessionConfig) => void;
  onConnectNewTab: (session: SessionConfig) => void;
  onEdit: (session: SessionConfig) => void;
  onMove: (session: SessionConfig, target: SessionDrop) => Promise<void>;
  onRename: (session: SessionConfig, newName: string) => Promise<void>;
  onDuplicate: (session: SessionConfig) => void;
  onDelete: (session: SessionConfig) => void;
  onManageGroups: (action: GroupAction) => void;
  onAddSession: (group?: string) => void;
}

type SidebarMenu =
  | { kind: "session"; x: number; y: number; session: SessionConfig }
  | { kind: "group"; x: number; y: number; group: string }
  | { kind: "blank"; x: number; y: number };

export function SessionSidebar({
  jump, onAddGateway, collapsedGroups, onCollapsedChange,
  width,
  sessions,
  groups,
  onConnect,
  onConnectNewTab,
  onEdit,
  onRename,
  onMove,
  onDuplicate,
  onDelete,
  onManageGroups,
  onAddSession,
}: Props) {
  const [keyword, setKeyword] = useState("");
  const expandGroup = (group: string) => {
    if (collapsedGroups.includes(group)) onCollapsedChange(collapsedGroups.filter(name => name !== group));
  };
  const gateway = jump?.gateway;
  const directory = useJumpDirectory(jump, keyword);
  const [folded, setFolded] = useState(false);
  const [searchCollapsed, setSearchCollapsed] = useState<Record<string,boolean>>({});
  const [searchFolded, setSearchFolded] = useState(false);
  const gatewayExpanded = keyword.trim() ? !searchFolded : !folded;
  const gatewayRow = useRef<HTMLDivElement>(null);
  const isGateway = (item:SessionConfig) => item.protocol === "jumpserver" && gateway?.config.id === item.id;
  useEffect(() => {
    if (!gateway) return;
    setFolded(false);
    setKeyword("");
    const group = gateway.config.group.trim() || DEFAULT_GROUP;
    expandGroup(group);
    const frame = requestAnimationFrame(()=>gatewayRow.current?.scrollIntoView({block:"nearest"}));
    return () => cancelAnimationFrame(frame);
  }, [gateway?.profile]);
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  const [renaming, setRenaming] = useState<{ session: SessionConfig; value: string } | null>(null);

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

  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<SessionDrop | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState("");
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), []);

  const moveSession = async (session: SessionConfig, target: SessionDrop) => {
    const { group } = target;
    setMoving(true);
    try {
      await onMove(session, target);
      expandGroup(group);
      const q = keyword.trim().toLowerCase();
      if (q && ![session.name, session.host, folderLabel(group)].some((v) => v.toLowerCase().includes(q))) {
        setKeyword("");
      }
    } catch (error) {
      setMoveError(`移动失败：${String(error)}`);
    } finally {
      setMoving(false);
    }
  };

  const startDrag = (event: React.PointerEvent<HTMLDivElement>, session: SessionConfig) => {
    if (moving || event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    const item: HTMLDivElement = event.currentTarget;
    const tree = item.closest<HTMLElement>(".sidebar-tree")!;
    const { pointerId, clientX: startX, clientY: startY } = event;
    const source = session.group.trim() || DEFAULT_GROUP;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let active = false;
    let frame = 0;
    let x = startX;
    let y = startY;

    const targetAt = (left: number, top: number): SessionDrop | null => {
      const hit = document.elementFromPoint(left, top);
      const folder = hit?.closest<HTMLElement>("[data-session-folder]");
      const group = folder?.dataset.sessionFolder;
      if (!folder || !tree.contains(folder) || !group) return null;
      const row = hit?.closest<HTMLElement>("[data-session-id]");
      const anchorId = row?.dataset.sessionId;
      if (!row || !anchorId) {
        return group === source ? null : { group, anchorId: null, after: true };
      }
      if (anchorId === session.id) return null;
      const rect = row.getBoundingClientRect();
      const after = top >= rect.top + rect.height / 2;
      return { group, anchorId, after };
    };

    const update = () => {
      const rect = tree.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        const speed = y < rect.top + 28 ? -7 : y > rect.bottom - 28 ? 7 : 0;
        if (speed) tree.scrollTop += speed;
      }
      const next = targetAt(x, y);
      setDrop((prev) =>
        prev?.group === next?.group && prev?.anchorId === next?.anchorId && prev?.after === next?.after
          ? prev : next,
      );
      frame = requestAnimationFrame(update);
    };

    const cancel = () => {
      controller.abort();
      cancelAnimationFrame(frame);
      cancelDrag.current = null;
      if (item.hasPointerCapture(pointerId)) item.releasePointerCapture(pointerId);
      setDragging(null);
      setDrop(null);
    };
    cancelDrag.current = cancel;
    item.setPointerCapture(pointerId);
    item.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (active || Math.hypot(x - startX, y - startY) < 5) return;
      active = true;
      setMenu(null);
      setMoveError("");
      setDragging(session.id);
      frame = requestAnimationFrame(update);
    }, options);
    item.addEventListener("pointerup", (e) => {
      if (e.pointerId !== pointerId) return;
      const target = active && targetAt(e.clientX, e.clientY);
      cancel();
      if (target) void moveSession(session, target);
    }, options);
    item.addEventListener("lostpointercapture", cancel, options);
    item.addEventListener("pointercancel", cancel, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") cancel();
    }, options);
  };

  const grouped = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const map = new Map<string, SessionConfig[]>();
    for (const rawGroup of groups) {
      const group = rawGroup.trim();
      if (!group) continue;
      if (q && !folderLabel(group).toLowerCase().includes(q)) continue;
      if (!map.has(group)) map.set(group, []);
    }
    const listSessions = gateway?.test && !sessions.some(s => s.id === gateway.config.id)
      ? [gateway.config, ...sessions] : sessions;
    for (const s of listSessions) {
      if (
        q && !(gateway?.config.id === s.id && directory.count > 0) &&
        !s.name.toLowerCase().includes(q) &&
        !s.host.toLowerCase().includes(q) &&
        !folderLabel(s.group).toLowerCase().includes(q)
      ) {
        continue;
      }
      const group = s.group.trim() || DEFAULT_GROUP;
      const list = map.get(group) ?? [];
      list.push(s);
      map.set(group, list);
    }
    const entries = Array.from(map.entries()).sort(([a], [b]) => compareGroups(a, b));
    // Append hidden destinations without shifting the row under the pointer.
    if (dragging && q) {
      for (const group of groups) {
        if (!map.has(group)) entries.push([group, []]);
      }
    }
    return entries;
  }, [sessions, groups, keyword, dragging, gateway, directory.count]);

  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    el.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - el.offsetWidth)) + "px";
    el.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - el.offsetHeight)) + "px";
  }, [menu]);

  const manageFolders = () => {
    setMenu(null);
    onManageGroups({ kind: "add" });
  };

  const renderNewSubmenu = (targetGroup?: string) => (
    <NewSessionMenu
      onGateway={() => {setMenu(null); onAddGateway(targetGroup);}}
      onFolder={() => {
        setMenu(null);
        onManageGroups({ kind: "create" });
      }}
      onSession={() => {
        setMenu(null);
        onAddSession(targetGroup);
      }}
    />
  );

  const toggleGroup = (group: string) => {
    if (keyword.trim()) {
      setSearchCollapsed(prev => ({ ...prev, [group]: !prev[group] }));
    } else if (collapsedGroups.includes(group)) {
      expandGroup(group);
    } else {
      onCollapsedChange([...collapsedGroups, group]);
    }
  };

  return (
    <aside className="sidebar" style={{ width, position:"relative" }}>
      <div className="sidebar-search">
        <input
          value={keyword}
          onChange={(e) => { setKeyword(e.target.value); setSearchFolded(false); setSearchCollapsed({}); }}
          placeholder="搜索会话 / 资产 / IP / 文件夹…"
        />
      </div>

      {moveError && (
        <button className="sftp-error" role="alert" onClick={() => setMoveError("")}>
          {moveError} ×
        </button>
      )}
      <div
        className={dragging ? "sidebar-tree dragging" : "sidebar-tree"}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ kind: "blank", x: e.clientX, y: e.clientY });
        }}
      >
        {grouped.length === 0 ? (
          <div style={{ padding: "20px 10px", textAlign: "center", color: "var(--text-muted)" }}>
            {sessions.length === 0 ? "暂无会话，右键选择「新建 → 新对话」" : "无匹配结果"}
          </div>
        ) : (
          grouped.map(([group, items]) => {
            const isCollapsed = keyword.trim() ? searchCollapsed[group] === true : collapsedGroups.includes(group);
            return (
              <div
                key={group}
                data-session-folder={group}
                className={drop?.group === group && !drop.anchorId ? "folder-drop-target" : undefined}
                style={{ marginBottom: 4 }}
              >
                <div
                  className="group-header"
                  onClick={() => toggleGroup(group)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ kind: "group", x: e.clientX, y: e.clientY, group });
                  }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <Folder size={14} />
                  <span>{folderLabel(group)}</span>
                  <span className="group-count">{items.length}</span>
                </div>

                {!isCollapsed &&
                  items.map((item) => (
                    <Fragment key={item.id}>
                    <div
                      ref={isGateway(item) ? gatewayRow : undefined}
                      style={item.protocol==="jumpserver" ? {paddingLeft:2,gap:4} : undefined}
                      className={dragging === item.id ? "session-item drag-source" : "session-item"}
                      data-session-id={item.id}
                      data-insert={drop?.anchorId === item.id ? (drop.after ? "after" : "before") : undefined}
                      onPointerDown={(event) => { if(item.id) startDrag(event, item); }}
                      onDoubleClick={() => {if (isGateway(item)) {setFolded(false); jump?.home();} else onConnect(item);}}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!item.id) {onEdit(item);return;}
                        setMenu({ kind: "session", x: e.clientX, y: e.clientY, session: item });
                      }}
                      title={`双击连接 ${item.username}@${item.host}:${item.port}，拖拽排序或移动到其他文件夹，右键管理`}
                    >
                      {item.protocol === "jumpserver" ? <>
                        <button className="icon-btn" style={{width:16,flexShrink:0}}
                          aria-expanded={isGateway(item) && gatewayExpanded}
                          title={isGateway(item) ? "展开或收起资产" : "连接堡垒机"}
                          onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
                          onClick={()=>{if (!isGateway(item)) onConnect(item); else if (keyword.trim()) setSearchFolded(v=>!v); else setFolded(v=>!v);}}>
                          {isGateway(item) && gatewayExpanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
                        </button>
                        <Globe size={14} color="var(--accent)" style={{flexShrink:0}}/>
                      </> : <Server
                        size={14}
                        style={{
                          color: item.protocol === "ftp" ? "#f59e0b" : "var(--accent)",
                          flexShrink: 0,
                        }}
                      />}
                      <div className="session-meta">
                        <div className="session-name">
                          {item.name}{item.protocol === "jumpserver" && <small style={{color:"var(--accent)"}}> · JumpServer</small>}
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
                      {isGateway(item) && <>
                        <span className="group-count">{directory.count}</span>
                        <button className="icon-btn" title="刷新授权资产" disabled={directory.busy}
                          onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
                          onClick={()=>{setFolded(false);setSearchFolded(false);void directory.refresh();}}>
                          <RefreshCw className={directory.busy ? "spin" : undefined} size={13}/>
                        </button>
                      </>}
                    </div>
                    {isGateway(item) && gatewayExpanded && <>
                      {gateway?.test && <button className="btn" onClick={()=>onEdit(gateway.config)}>测试中 · 返回编辑并保存</button>}
                      {(directory.busy || directory.refreshStatus) && (
                        <div role="status" style={{padding:"4px 8px 4px 32px", fontSize:12, color:"var(--text-primary)"}}>
                          {directory.busy ? "正在加载资产…" : directory.refreshStatus}
                        </div>
                      )}
                      {directory.rows}
                    </>}
                    </Fragment>
                  ))}
              </div>
            );
          })
        )}
      </div>

      {jump && directory.overlay}
      {menu && (
        <div
          className="ctx-menu"
          ref={menuRef}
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
                  if (isGateway(target)) setFolded(false);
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
                {menu.session.protocol === "jumpserver" ? "重新登录" : "新窗口打开"}
              </button>
              <div className="ctx-sep" />
              {isGateway(menu.session) && <>
                <button className="ctx-item" disabled={directory.busy} onClick={()=>{setMenu(null);setFolded(false);void directory.refresh();}}>
                  <RefreshCw size={13}/>刷新资产
                </button>
                {directory.hasTree && <button className="ctx-item" onClick={()=>{setMenu(null);directory.toggleFlat();}}>
                  {directory.flat ? "显示授权树" : "显示全部资产"}
                </button>}
                {gateway?.apiId && jump?.useWeb && <button className="ctx-item" onClick={()=>{setMenu(null);jump.useWeb?.();}}>切换到网页登录</button>}
                {(gateway?.apiId || gateway?.deferred) && jump?.logout && <button className="ctx-item" onClick={()=>{setMenu(null);jump.logout?.();}}>断开堡垒机</button>}
              </>}
              {renderNewSubmenu(menu.session.group.trim() || DEFAULT_GROUP)}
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
          <button className="ctx-item" onClick={manageFolders}>
            <Folder size={13} /> 文件夹管理
          </button>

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

          {menu.kind === "group" && menu.group !== DEFAULT_GROUP && (
            <>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setMenu(null);
                  onManageGroups({ kind: "rename", group: menu.group });
                }}
              >
                <Pencil size={13} /> 重命名文件夹
              </button>
              <button
                className="ctx-item danger"
                onClick={() => {
                  setMenu(null);
                  onManageGroups({ kind: "delete", group: menu.group });
                }}
              >
                <Trash2 size={13} /> 删除文件夹
              </button>
            </>
          )}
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
