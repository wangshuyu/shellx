import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ArrowRightToLine, Copy, Globe, History, ListX, MonitorCog, Plus, RotateCw, Settings, Trash2, Undo2, X } from "lucide-react";
import { Menu } from "@tauri-apps/api/menu";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { message } from "@tauri-apps/plugin-dialog";
import type { TabItem } from "./tabItems";
import type { useRecentTabs } from "./useRecentTabs";
import "./TabBar.css";

interface Props {
  items: TabItem[];
  active: string | null;
  nativeMenu: boolean;
  locked: boolean;
  recent: ReturnType<typeof useRecentTabs>;
  select: (id: string) => void;
  close: (ids: string[], keep?: string) => void;
  reconnect: (id: string) => void;
  duplicate: (id: string) => void;
  manager: () => void;
}

type Action = { text: string; icon: typeof X; enabled: boolean; action: () => void };
const icons = { manager: MonitorCog, settings: Settings, gateway: Globe };

export function TabBar({ items, active, nativeMenu, locked, recent, select, close, reconnect, duplicate, manager }: Props) {
  const [menu, setMenu] = useState<{ id?: string; x: number; y: number }>();
  const selected = useRef<HTMLDivElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({block: "nearest", inline: "nearest"});
  }, [active]);
  useEffect(() => {
    if (locked) setMenu(undefined);
  }, [locked]);
  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(undefined);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);

  function actions(id?: string): Action[] {
    if (!id) return [
      ...recent.entries.map(entry => ({ text: entry.title, icon: Undo2, enabled: true,
        action: () => void recent.reopen(entry) })),
      { text: "清空最近关闭记录", icon: Trash2, enabled: !!recent.entries.length, action: recent.clear },
    ];
    const tab = items.find(item => item.id === id);
    if (!tab) return [];
    const right = items.slice(items.indexOf(tab) + 1).map(item => item.id);
    const others = items.filter(item => item !== tab).map(item => item.id);
    const result: Action[] = [
      { text: "关闭", icon: X, enabled: tab.canClose !== false, action: () => close([id]) },
      { text: "关闭右侧全部", icon: ArrowRightToLine, enabled: !!right.length, action: () => close(right, id) },
      { text: "关闭其它标签", icon: ListX, enabled: !!others.length, action: () => close(others, id) },
    ];
    if (tab.canDuplicate) result.push(
      { text: "重连", icon: RotateCw, enabled: true, action: () => reconnect(id) },
      { text: "复制标签", icon: Copy, enabled: true, action: () => duplicate(id) },
    );
    result.push({ text: "恢复关闭的标签", icon: Undo2, enabled: !!recent.entries.length,
      action: () => void recent.reopen() });
    return result;
  }

  async function popup(event: MouseEvent, id?: string) {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const x = id ? event.clientX : rect.right, y = id ? event.clientY : rect.bottom + 4;
    const entries = actions(id);
    // Native child WebViews cover HTML overlays.
    if (nativeMenu) {
      try {
        const menu = await Menu.new({ items: entries.map(({ text, enabled, action }) => ({text, enabled, action})) });
        try { await menu.popup(new LogicalPosition(x, y)); }
        finally { await menu.close(); }
      } catch (error) {
        await message(String(error), { title: "无法打开标签菜单", kind: "error" });
      }
      return;
    }
    const width = id ? 200 : 290;
    setMenu({ id, x: Math.max(4, Math.min(id ? x : x - width, window.innerWidth - width - 6)),
      y: Math.max(4, Math.min(y, window.innerHeight - entries.length * 34 - 18)) });
  }
  const options = menu ? actions(menu.id) : [];
  return <>
    <div className="tab-bar">
      {items.map(tab => {
        const Icon = tab.icon && icons[tab.icon];
        const disabled = tab.canClose === false;
        return <div key={tab.id} ref={tab.id === active ? selected : undefined}
          className={`host-tab ${active === tab.id ? "active" : ""}`}
          onClick={() => select(tab.id)} onContextMenu={e => void popup(e, tab.id)}
          onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
          onAuxClick={e => { if (e.button === 1 && !disabled) { e.preventDefault(); close([tab.id]); } }}>
          {tab.status && <span className={"status-dot " + tab.status} />}
          {Icon && <Icon size={13} className="host-tab-icon" />}
          <span className="host-tab-title" title={tab.title ?? tab.name}>{tab.name}</span>
          {tab.hint && <small role="status">{tab.hint}</small>}
          <button className="icon-btn" disabled={disabled} title={tab.closeTitle}
            onClick={e => { e.stopPropagation(); close([tab.id]); }}><X size={12}/></button>
        </div>;
      })}
      <button className="icon-btn" onClick={manager} title="打开会话管理 (Alt+O)"><Plus size={15} /></button>
      <button className="icon-btn recent-tabs" title="最近关闭 (Ctrl+Shift+T 恢复上一个)" aria-label="最近关闭"
        disabled={!recent.entries.length} aria-expanded={!!menu && !menu.id} onClick={e => void popup(e)}>
        <History size={15} />
      </button>
    </div>
    {menu && !!options.length && !locked && <div className="ctx-menu tab-actions"
      style={{ left: menu.x, top: menu.y, width: menu.id ? 200 : 290 }}
      onPointerDown={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
      {!menu.id && <div className="recent-heading">最近关闭 <kbd>Ctrl+Shift+T</kbd></div>}
      {options.map(({ text, icon: Icon, enabled, action }, index) =>
        <button key={index} className="ctx-item" disabled={!enabled} onClick={() => {
          setMenu(undefined);
          action();
        }}><Icon size={13}/><span title={text}>{text}</span></button>)}
    </div>}
  </>;
}
