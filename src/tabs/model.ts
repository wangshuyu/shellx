import type { OpenTab, SessionConfig } from "../types";
import type { Layout } from "./history";

export const SETTINGS_TAB_ID = "__shellx_settings__";
export const JUMP_ID = "__jumpserver__";
export const MANAGER_TAB_ID = "__shellx_manager__";

export function createTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createSessionTab(session: SessionConfig, layout?: Layout): OpenTab {
  const mode = session.protocol === "ftp" ? "sftp" : layout?.mode || session.defaultMode || "shell";
  return {
    tabId: createTabId(),
    session,
    mode,
    status: "connecting",
    sftpActivated: mode === "sftp" || !!layout?.splitView,
    splitView: !!layout?.splitView && session.protocol === "ssh",
    split: layout?.split && session.protocol === "ssh" ? {
      ...layout.split, paneId: createTabId(), status: "connecting", connectSeq: 1,
    } : undefined,
    connectSeq: 1,
  };
}
