import { useCallback, type Dispatch, type SetStateAction } from "react";
import { api } from "../api";
import { transferring } from "../activeTransfers";
import { message } from "@tauri-apps/plugin-dialog";
import type { OpenTab, TabMode, ConnStatus } from "../types";
import { createTabId } from "./model";

export function useTerminalSplits(tabs: OpenTab[], setTabs: Dispatch<SetStateAction<OpenTab[]>>,
  activeTab: OpenTab | null, activeTabId: string | null, setActiveTabId: (id: string) => void) {
  const splitView = !!activeTab?.splitView;
  const switchMode = useCallback((tabId: string, mode: TabMode) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, mode, splitView: false, sftpActivated: t.sftpActivated || mode === "sftp" }
          : t,
      ),
    );
  }, [setTabs]);

  const splitTerminal = (source: OpenTab, verticallyStacked: boolean, session = source.session) => {
    setActiveTabId(source.tabId);
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId !== source.tabId
          ? t
          : {
              ...t,
              mode: "shell",
              splitView: false,
              split: t.split
                ? { ...t.split, stacked: verticallyStacked }
                : {
                    session,
                    paneId: createTabId(),
                    stacked: verticallyStacked,
                    ratio: 50,
                    status: "connecting",
                    connectSeq: 1,
                  },
            },
      ),
    );
  };

  const unsplitTerminal = (tabId: string) => {
    const target = tabs.find((t) => t.tabId === tabId);
    if (!target?.split) return;
    api.sshDisconnect(target.split.paneId).catch(() => {});
    setTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, split: undefined } : t)),
    );
  };

  const closeSplitPane = (tabId: string, which: "primary" | "secondary") => {
    if (which === "secondary") {
      unsplitTerminal(tabId);
      return;
    }
    const target = tabs.find((t) => t.tabId === tabId);
    if (!target?.split) return;
    if (transferring(tabId)) {
      void message("请先完成或停止该标签的文件传输。");
      return;
    }
    const promoted = target.split;
    api.sshDisconnect(tabId).catch(() => {});
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? {
              ...t,
              tabId: promoted.paneId,
              session: promoted.session,
              jumpAssetKey: promoted.session === t.session ? t.jumpAssetKey : undefined,
              slotKey: t.slotKey ?? t.tabId,
              status: promoted.status,
              error: promoted.error,
              connectSeq: promoted.connectSeq,
              sftpActivated: false,
              split: undefined,
            }
          : t,
      ),
    );
    if (activeTabId === tabId) {
      setActiveTabId(promoted.paneId);
    }
  };

  const updateSplitRatio = useCallback((tabId: string, ratio: number) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId && t.split ? { ...t, split: { ...t.split, ratio } } : t,
      ),
    );
  }, [setTabs]);

  const updateSplitStatus = useCallback((tabId: string, status: ConnStatus, error?: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId && t.split
          ? { ...t, split: { ...t.split, status, error } }
          : t,
      ),
    );
  }, [setTabs]);

  const reconnectSplitPane = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId && t.split
          ? {
              ...t,
              split: {
                ...t.split,
                status: "connecting",
                error: undefined,
                connectSeq: t.split.connectSeq + 1,
              },
            }
          : t,
      ),
    );
  }, [setTabs]);

  const toggleSplitView = useCallback(() => {
    setTabs(prev => prev.map(t => t.tabId === activeTabId && t.session.protocol === "ssh"
      ? { ...t, splitView: !t.splitView, sftpActivated: true } : t));
  }, [activeTabId, setTabs]);

  return { splitView, switchMode, splitTerminal, unsplitTerminal, closeSplitPane,
    updateSplitRatio, updateSplitStatus, reconnectSplitPane, toggleSplitView };
}
