import type { OpenTab, SessionConfig } from "../types";
import type { Layout } from "./history";

export const SETTINGS_TAB_ID = "__shellx_settings__";
export const JUMP_ID = "__jumpserver__";
export const MANAGER_TAB_ID = "__shellx_manager__";

export function createTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createSessionTab(session: SessionConfig, layout?: Layout, secondary?: SessionConfig): OpenTab {
  const mode = session.protocol === "ftp" ? "sftp" : layout?.mode || session.defaultMode || "shell";
  const split = layout?.split;
  const peer = split?.sessionId ? secondary : session;
  return {
    tabId: createTabId(),
    session,
    mode,
    status: "connecting",
    sftpActivated: mode === "sftp" || !!layout?.splitView,
    splitView: !!layout?.splitView && session.protocol === "ssh",
    split: split && session.protocol === "ssh" && peer?.protocol === "ssh" && (!split.sessionId || peer.id === split.sessionId) ? {
      stacked: split.stacked, ratio: split.ratio, session: peer,
      paneId: createTabId(), status: "connecting", connectSeq: 1,
    } : undefined,
    connectSeq: 1,
  };
}
