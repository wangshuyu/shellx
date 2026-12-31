import { TreeIcon } from "./TreeIcon";
import { sidebarConnection, sidebarDelete } from "../sidebarConnection";
import { createPortal } from "react-dom";
import { useJumpDirectory, type JumpControls } from "./JumpDirectory";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Columns2,
  Rows2,
  Settings,
  SquarePlus,
  Folder,
  FolderOpen,
  RefreshCw,
  Pencil,
  Play,
  Star,
  Trash2,
} from "lucide-react";
import { compareGroups, DEFAULT_GROUP, folderLabel, reorderFavorite, type SessionDrop } from "../sessionFolders";
import { NewSessionMenu } from "./SessionSubmenu";
import type { GroupAction } from "./GroupManager";
import { api } from "../api";
import type { SessionConfig } from "../types";

const FAVORITES = "\0favorites";

function SessionLabel({ item, count }: { item: SessionConfig; count?: number }) {
  return <>
    <TreeIcon kind={item.protocol} />
    <div className="session-meta">
      <div className="session-name">{item.name}</div>
      {count !== undefined && <small className="group-count">{count}</small>}
      {item.protocol === "jumpserver" && <small className="session-protocol">JumpServer</small>}
    </div>
  </>;
}

interface Props {
  favorites: string[];
  favoriteAssetNames: Record<string,string>;
  saveFavoriteNames: (names: Record<string,string>) => void;
  onReorderFavorites: (keys: string[]) => void;
  onToggleFavorite: (key: string) => void;
  jump?: JumpControls;
  onAddGateway: (group?: string) => void;
  collapsedGroups: string[];
  onCollapsedChange: (groups: string[]) => void;
  width: number;
  sessions: SessionConfig[];
  groups: string[];
  onConnect: (session: SessionConfig) => void;
  onConnectFavoriteGateway: (session: SessionConfig, key: string) => void;
  onSplitConnect?: (session: SessionConfig, stacked: boolean) => void;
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
  jump, onAddGateway, collapsedGroups, onCollapsedChange, favorites, onToggleFavorite, onReorderFavorites, favoriteAssetNames, saveFavoriteNames,
  width,
  sessions,
  groups,
  onConnect,
  onConnectFavoriteGateway,
  onConnectNewTab,
  onSplitConnect,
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
  const favoriteKeys = useMemo(() => new Set(favorites), [favorites]);
  const favoriteSessions = new Map(sessions.filter(s => favoriteKeys.has("session:" + s.id)).map(s => ["session:" + s.id, s]));
  const star = (key: string) => {
    const saved = favoriteKeys.has(key);
    return <button className="icon-btn favorite-star" aria-label={saved ? "取消收藏" : "添加到收藏"}
      aria-pressed={saved} onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); onToggleFavorite(key); }}>
      <Star size={13} fill={saved ? "currentColor" : "none"}/>
    </button>;
  };
  const directory = useJumpDirectory(jump, keyword, favoriteKeys, star,
    { sessions, onConnect: onConnectFavoriteGateway, names: favoriteAssetNames, saveNames: saveFavoriteNames });
  const favoriteCount = favoriteSessions.size + directory.favoriteRows.size;
  const [folded, setFolded] = useState(false);
  const [searchCollapsed, setSearchCollapsed] = useState<Record<string,boolean>>({});
  const favoritesClosed = keyword.trim() ? searchCollapsed[FAVORITES] : collapsedGroups.includes(FAVORITES);
  const showFavorites = !keyword.trim() || "收藏".includes(keyword.trim());
  const [searchFolded, setSearchFolded] = useState(false);
  const gatewayExpanded = keyword.trim() ? !searchFolded : !folded;
  const gatewayRow = useRef<HTMLDivElement>(null);
  const isGateway = (item:SessionConfig) => item.protocol === "jumpserver" && gateway?.config.id === item.id;
  const dragged = useRef(false);
  const connectSession = (item: SessionConfig) => {
    if (isGateway(item)) {
      setFolded(false);
      setSearchFolded(false);
    }
    onConnect(item);
  };
  const toggleGateway = () => {
    if (keyword.trim()) setSearchFolded(value => !value);
    else setFolded(value => !value);
  };
  const gatewayFolderProps = {
    title: `${gateway?.config.host} · 点击${gatewayExpanded ? "收起" : "展开"}资产`,
    tabIndex: 0,
    "aria-expanded": gatewayExpanded,
    onClick: (e: React.MouseEvent<HTMLDivElement>) => {
      // A double-click also fires two clicks. Toggle only on the first.
      if (e.detail <= 1 && !dragged.current) toggleGateway();
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget || e.repeat || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      toggleGateway();
    },
  };
  useLayoutEffect(() => {
    if (!gateway) return;
    if (gateway.favoriteAssetKey) {
      setFolded(true);
      setSearchFolded(true);
      return;
    }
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

  const startDrag = (event: React.PointerEvent<HTMLDivElement>, sourceItem: SessionConfig | string) => {
    if (moving || event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    const session = typeof sourceItem === "string" ? null : sourceItem;
    // Capture on the clickable row. Capturing on the favorites wrapper redirects
    // dblclick to that wrapper, bypassing the session's connection handler.
    const item = (event.target as Element).closest<HTMLElement>(".session-item");
    if (!item) return;
    const tree = item.closest<HTMLElement>(".sidebar-tree")!;
    const { pointerId, clientX: startX, clientY: startY } = event;
    const source = session?.group.trim() || DEFAULT_GROUP;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let active = false;
    let frame = 0;
    let x = startX;
    let y = startY;

    const targetAt = (left: number, top: number): SessionDrop | null => {
      const hit = document.elementFromPoint(left, top);
      if (typeof sourceItem === "string") {
        const row = hit?.closest<HTMLElement>("[data-favorite-key]");
        const anchorId = row?.dataset.favoriteKey;
        if (!row || !anchorId || anchorId === sourceItem || !tree.contains(row)) return null;
        const rect = row.getBoundingClientRect();
        return { group: FAVORITES, anchorId, after: top >= rect.top + rect.height / 2 };
      }
      const folder = hit?.closest<HTMLElement>("[data-session-folder]");
      const group = folder?.dataset.sessionFolder;
      if (hit?.closest("[data-favorites]")) return {group:FAVORITES, anchorId:null, after:false};
      if (!folder || !tree.contains(folder) || !group) return null;
      const row = hit?.closest<HTMLElement>("[data-session-id]");
      const anchorId = row?.dataset.sessionId;
      if (!row || !anchorId) {
        return group === source ? null : { group, anchorId: null, after: true };
      }
      if (anchorId === sourceItem.id) return null;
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
      dragged.current = true;
      setMenu(null);
      setMoveError("");
      setDragging(typeof sourceItem === "string" ? sourceItem : sourceItem.id);
      frame = requestAnimationFrame(update);
    }, options);
    item.addEventListener("pointerup", (e) => {
      if (e.pointerId !== pointerId) return;
      const target = active && targetAt(e.clientX, e.clientY);
      cancel();
      if (!target) return;
      if (typeof sourceItem === "string") {
        if (target.anchorId) onReorderFavorites(reorderFavorite(favorites, sourceItem, target.anchorId, target.after));
      } else if (target.group === FAVORITES) {
        const key = "session:" + sourceItem.id;
        if (!favoriteKeys.has(key)) onToggleFavorite(key);
        expandGroup(FAVORITES);
      } else void moveSession(sourceItem, target);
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

  const deleteKey = (confirm: () => void) => (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!menu && !renaming && !dragging && !moving) sidebarDelete(event, confirm);
  };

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

      {(moveError || jump) && createPortal(<>
        <div className="sidebar-notices">
          {moveError && <button className="sftp-error" role="alert" onClick={() => setMoveError("")}>{moveError} ×</button>}
          {jump && directory.notice}
        </div>
        {jump && directory.accountDialog}
      </>, document.body)}
      <div
        className={dragging ? "sidebar-tree dragging" : "sidebar-tree"}
        onContextMenu={(e) => {
          e.preventDefault();
          if ((e.target as HTMLElement).closest(".jump-row, .favorite-row:has(.jump-row)")) {
            e.stopPropagation();
            setMenu(null);
            return;
          }
          setMenu({ kind: "blank", x: e.clientX, y: e.clientY });
        }}
      >
        {showFavorites && (
          <div data-favorites className={drop?.group === FAVORITES && !drop.anchorId ? "folder-drop-target" : undefined} style={{marginBottom:4}}>
            <div className="group-header" onClick={() => toggleGroup(FAVORITES)}
              aria-label="收藏">
              {favoritesClosed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
              <Star className="tree-icon tree-icon-folder" size={16} strokeWidth={1.5}/>
              <span>收藏</span><span className="group-count">{favoriteCount}</span>
            </div>
            {!favoritesClosed && Array.from(favoriteKeys, key => {
              const item = favoriteSessions.get(key);
              const asset = directory.favoriteRows.get(key);
              if (!item && !asset) return null;
              return <div key={key} data-favorite-key={key}
                className={dragging === key ? "drag-source" : undefined}
                data-insert={drop?.anchorId === key ? (drop.after ? "after" : "before") : undefined}
                onPointerDownCapture={() => { dragged.current = false; }}
                onPointerDown={event => startDrag(event, key)}
                onDoubleClickCapture={event => {
                  if (dragged.current) event.stopPropagation();
                }}>
                {item ? <div className="session-item favorite-row"
                  onKeyDownCapture={deleteKey(() => onDelete(item))}
                  {...sidebarConnection(item.host, () => connectSession(item))}
                  onContextMenu={e => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({kind:"session", session:item, x:e.clientX, y:e.clientY});
                  }}>
                  <SessionLabel item={item} />
                  {star(key)}
                </div> : asset}
              </div>;
            })}
          </div>
        )}
        {grouped.length === 0 && !(showFavorites && favoriteCount) ? (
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
                  tabIndex={0}
                  onKeyDownCapture={group === DEFAULT_GROUP ? undefined : deleteKey(() => onManageGroups({ kind: "delete", group }))}
                  onClick={() => toggleGroup(group)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ kind: "group", x: e.clientX, y: e.clientY, group });
                  }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <TreeIcon kind={isCollapsed ? "folder" : "openFolder"} />
                  <span>{folderLabel(group)}</span>
                  <span className="group-count">{items.length}</span>
                </div>

                {!isCollapsed &&
                  items.map((item) => (
                    <Fragment key={item.id}>
                    <div
                      ref={isGateway(item) ? gatewayRow : undefined}
                      className={dragging === item.id ? "session-item drag-source" : "session-item"}
                      data-session-id={item.id}
                      onKeyDownCapture={item.id ? deleteKey(() => onDelete(item)) : undefined}
                      data-insert={drop?.anchorId === item.id ? (drop.after ? "after" : "before") : undefined}
                      onPointerDown={(event) => {
                        dragged.current = false;
                        if (item.id) startDrag(event, item);
                      }}
                      {...(isGateway(item) ? gatewayFolderProps : sidebarConnection(
                        item.protocol === "jumpserver" ? item.host : `${item.username}@${item.host}:${item.port}`,
                        () => connectSession(item),
                      ))}
                      onDoubleClickCapture={e => { if (dragged.current) e.stopPropagation(); }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!item.id) {onEdit(item);return;}
                        setMenu({ kind: "session", x: e.clientX, y: e.clientY, session: item });
                      }}
                    >
                      {isGateway(item) && (
                        <button className="icon-btn gateway-toggle"
                          aria-expanded={gatewayExpanded}
                          aria-label="展开或收起资产" title="展开或收起资产"
                          onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
                          onClick={e => { e.stopPropagation(); if (e.detail <= 1) toggleGateway(); }}>
                          {gatewayExpanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
                        </button>
                      )}
                      <SessionLabel item={item} count={isGateway(item) ? directory.count : undefined} />
                      {isGateway(item) && (
                        <button className="icon-btn" aria-label="刷新授权资产" disabled={directory.busy}
                          onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
                          onClick={e => { e.stopPropagation(); void directory.refresh(); }}>
                          <RefreshCw className={directory.refreshing ? "spin" : undefined} size={13}/>
                        </button>
                      )}
                      {item.id && star("session:" + item.id)}
                    </div>
                    {isGateway(item) && gatewayExpanded && <>
                      {gateway?.test && <button className="btn" onClick={()=>onEdit(gateway.config)}>测试中 · 返回编辑并保存</button>}
                      {directory.rows}
                    </>}
                    </Fragment>
                  ))}
              </div>
            );
          })
        )}
      </div>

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
                <SquarePlus size={13} />
                {menu.session.protocol === "jumpserver" ? "重新登录" : "新标签页打开"}
              </button>
              {menu.session.protocol === "ssh" && (
                <>
                  <div className="ctx-sep" />
                  <button className="ctx-item" disabled={!onSplitConnect} onClick={() => {
                    setMenu(null);
                    onSplitConnect?.(menu.session, false);
                  }}>
                    <Columns2 size={13} />向右分屏连接
                  </button>
                  <button className="ctx-item" disabled={!onSplitConnect} onClick={() => {
                    setMenu(null);
                    onSplitConnect?.(menu.session, true);
                  }}>
                    <Rows2 size={13} />向下分屏连接
                  </button>
                </>
              )}
              <div className="ctx-sep" />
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
              <button className="ctx-item danger" onClick={() => {
                setMenu(null);
                onDelete(menu.session);
              }}>
                <Trash2 size={13} />删除
              </button>
              <div className="ctx-sep" />
              <button className="ctx-item" onClick={() => {
                setMenu(null);
                onEdit(menu.session);
              }}>
                <Settings size={13} />属性
              </button>
            </>
          )}

          {menu.kind !== "session" && (
            <>
              {renderNewSubmenu(menu.kind === "group" ? menu.group : undefined)}
              <button className="ctx-item" onClick={manageFolders}>
                <Folder size={13} /> 文件夹管理
              </button>
              <div className="ctx-sep" />
              <button className="ctx-item" onClick={() => {
                setMenu(null);
                api.openAppDir().catch(console.error);
              }}>
                <FolderOpen size={13} />在资源管理器中打开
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
