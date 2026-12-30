import type { Gateway, JumpSession } from "../components/JumpDirectory";
import type { ConnStatus, OpenTab } from "../types";
import { jumpAssetKey } from "../jumpDirect.ts";
import { snapshot, type ClosedTab } from "./history.ts";
import { JUMP_ID, MANAGER_TAB_ID, SETTINGS_TAB_ID } from "./model.ts";

export interface TabItem {
  id: string;
  name: string;
  title?: string;
  closeTitle: string;
  icon?: "gateway" | "manager" | "settings";
  status?: ConnStatus;
  hint?: string;
  canDuplicate?: boolean;
  canClose?: boolean;
  history?: ClosedTab;
}

interface Workspace {
  tabs: OpenTab[];
  gateway: Gateway | null;
  jumpSessions: JumpSession[];
  jumpStatuses: Map<JumpSession, ConnStatus>;
  managerTabOpen: boolean;
  settingsTabOpen: boolean;
}

export function tabItems({ tabs, gateway, jumpSessions, jumpStatuses, managerTabOpen, settingsTabOpen }: Workspace) {
  const items: TabItem[] = tabs.map(tab => ({
    id: tab.tabId, name: tab.session.name, status: tab.status, closeTitle: "关闭标签",
    hint: tab.jumpAssetKey && tab.status === "connecting" ? (tab.preparing ? "加载中…" : "连接中…") : undefined,
    canDuplicate: !tab.preparing, history: snapshot(tab, !!tab.splitView),
  }));
  if (gateway) {
    const id = gateway.test ? "" : gateway.config.id;
    if (!gateway.apiId && !gateway.deferred) items.push({
      id: JUMP_ID, name: gateway.config.name || "JumpServer", icon: "gateway",
      closeTitle: jumpSessions.length ? "请先关闭资产标签" : "关闭 JumpServer",
      canClose: !jumpSessions.length, history: id ? { kind: "gateway", id } : undefined,
    });
    for (const asset of jumpSessions) items.push({
      id: JUMP_ID + asset.id, name: asset.name || asset.address, icon: "gateway",
      title: asset.protocol.toUpperCase() + " · " + asset.address,
      status: jumpStatuses.get(asset) ?? "connecting", closeTitle: "关闭资产",
      history: id ? { kind: "gateway", id, assetName: asset.name || asset.address,
        assetKey: "asset:" + jumpAssetKey(id, asset) } : undefined,
    });
  }
  if (managerTabOpen) items.push({ id: MANAGER_TAB_ID, name: "会话管理", closeTitle: "关闭会话管理",
    icon: "manager", history: { kind: "manager" } });
  if (settingsTabOpen) items.push({ id: SETTINGS_TAB_ID, name: "系统设置", closeTitle: "关闭设置标签",
    icon: "settings", history: { kind: "settings" } });
  return items;
}

// Batch-close uses the same ordering and records as a single close. A gateway
// stays open while an asset still needs it, including pending SSH authorization.
export function planClose(items: TabItem[], ids: string[], retained: Set<string>, keepGateway: boolean) {
  const closing = new Set(ids.filter(id => !retained.has(id)));
  if (keepGateway) closing.delete(JUMP_ID);
  const closed = items.flatMap(item => closing.has(item.id) && item.history
    ? [{ key: item.id, target: item.history }] : []);
  return { closing, closed };
}
