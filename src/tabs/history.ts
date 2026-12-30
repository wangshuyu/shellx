import type { OpenTab, SessionConfig, TabMode } from "../types";
import { favoriteGatewayId } from "../jumpDirect.ts";

export type Layout = {
  mode: TabMode;
  splitView: boolean;
  split?: { stacked: boolean; ratio: number; sessionId?: string };
};

export type ClosedTab =
  | { kind: "session"; id: string; protocol: "ssh" | "ftp"; layout: Layout }
  | { kind: "gateway"; id: string; assetKey?: string; assetName?: string }
  | { kind: "settings" }
  | { kind: "manager" };

export type RecentTab = { key: string; target: ClosedTab };

export function snapshot(tab: OpenTab, splitView: boolean): ClosedTab | undefined {
  if (tab.preparing) return;
  if (tab.jumpAssetKey) {
    const assetKey = "asset:" + tab.jumpAssetKey;
    const id = favoriteGatewayId(assetKey);
    if (id) return { kind: "gateway", id, assetName: tab.session.name, assetKey };
    return;
  }
  const { id, protocol } = tab.session;
  if (!id || protocol === "jumpserver") return;
  const split = tab.split && { stacked: tab.split.stacked, ratio: tab.split.ratio };
  const sessionId = tab.split?.session.id;
  return { kind: "session", id, protocol, layout: {
    mode: tab.mode, splitView: splitView && protocol === "ssh",
    split: split && sessionId && sessionId !== id ? { ...split, sessionId } : split,
  } };
}

// Keep only the session reference and presentation state. No credential, live
// terminal, process, transport or authorization token belongs in this list.
export function rememberTabs(previous: RecentTab[], closed: RecentTab[], activeId: string | null) {
  const active = closed.find(t => t.key === activeId);
  const ordered = closed.slice().reverse();
  if (active) {
    ordered.splice(ordered.indexOf(active), 1);
    ordered.unshift(active);
  }
  return [...ordered, ...previous].slice(0, 10);
}

export function recentTitle(target: ClosedTab, sessions: SessionConfig[]) {
  if (target.kind === "manager") return "会话管理";
  if (target.kind === "settings") return "系统设置";
  const current = sessions.find(s => s.id === target.id);
  if (!current) return;
  if (target.kind === "gateway") {
    if (current.protocol !== "jumpserver") return;
    return target.assetName ? current.name + " · " + target.assetName : current.name + " · JumpServer";
  }
  if (current.protocol !== target.protocol) return;
  const mode = target.protocol === "ftp" ? "FTP" : target.layout.splitView ? "SSH + SFTP" :
    target.layout.mode === "sftp" ? "SFTP" : target.layout.split ? "SSH 分屏" : "SSH";
  return current.name + " · " + mode;
}
