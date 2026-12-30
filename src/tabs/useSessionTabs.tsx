import { useCallback, type Dispatch, type SetStateAction } from "react";
import { message } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { transferring } from "../activeTransfers";
import { promptForm } from "../components/Prompt";
import type { OpenTab, SessionConfig, ConnStatus } from "../types";
import type { Layout } from "./history";
import { createSessionTab } from "./model";

export const releaseTab = (target: OpenTab) => {
  if (target.preparing) {
    target.preparing.abort();
    return;
  }
  if (target.split) api.sshDisconnect(target.split.paneId).catch(() => {});
  if (target.session.protocol === "ftp") {
    api.ftpDisconnect(target.tabId).catch(() => {});
  } else {
    api.sshDisconnect(target.tabId).catch(() => {});
  }
};

interface Options {
  tabs: OpenTab[];
  setTabs: Dispatch<SetStateAction<OpenTab[]>>;
  setActiveTabId: (id: string) => void;
  setSessions: (sessions: SessionConfig[]) => void;
  markBackupDirty: () => void;
  openGateway: (session: SessionConfig, options: { fresh: boolean }) => void;
}

export function useSessionTabs({ tabs, setTabs, setActiveTabId, setSessions, markBackupDirty, openGateway }: Options) {
  const openSessionTab = useCallback(async (session: SessionConfig, forceNew = false, preparing?: AbortController, layout?: Layout) => {
    if (session.protocol === "jumpserver") {
      openGateway(session, { fresh: forceNew });
      return;
    }
    if (!forceNew) {
      const existing = tabs.find((t) => t.session.id === session.id);
      if (existing) {
        setActiveTabId(existing.tabId);
        return;
      }
    }
    let resolved = session;
    if (session.authType === "password" && !session.password) {
      const data = await promptForm(
        `输入密码 · ${session.name}`,
        <>
          <small>
            {session.username ? `${session.username}@` : ""}
            {session.host}:{session.port}
          </small>
          {!session.username && (
            <label>
              用户名
              <input name="username" autoFocus required placeholder="请输入用户名" autoComplete="off" />
            </label>
          )}
          <label>
            密码
            <input
              name="password"
              type="password"
              autoFocus={!!session.username}
              placeholder="请输入密码（留空则尝试空密码）"
              autoComplete="off"
            />
          </label>
          {session.id && <label>
            <input name="remember" type="checkbox" defaultChecked />
            记住密码并保存到该会话
          </label>}
        </>,
        ["连接"],
        preparing?.signal,
      );
      if (!data) return;
      const password = String(data.get("password") ?? "");
      const username = session.username || String(data.get("username") ?? "").trim();
      resolved = { ...session, username, password };
      if (data.has("remember") && session.id) {
        try {
          const updated = await api.upsertSession(resolved);
          setSessions(updated);
          markBackupDirty();
          resolved = updated.find((s) => s.id === session.id) ?? resolved;
        } catch (e) {
          console.error(e);
        }
      }
    }
    if (preparing) {
      if (preparing.signal.aborted) return;
      setTabs(prev => prev.map(tab => tab.preparing === preparing
        ? { ...tab, session: resolved, preparing: undefined } : tab));
      return true;
    }
    if (document.documentElement.dataset.locked) return;
    const newTab = createSessionTab(resolved, layout);
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.tabId);
    return true;
  }, [tabs, setTabs, setSessions, setActiveTabId, markBackupDirty, openGateway]);


  const updateTabStatus = useCallback((tabId: string, status: ConnStatus, error?: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, status, error } : t)),
    );
  }, [setTabs]);

  const reconnectTab = useCallback((tabId: string) => {
    if (transferring(tabId)) { void message("该标签正在传输文件，请完成或停止后再重连。"); return; }
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, status: "connecting", error: undefined, connectSeq: t.connectSeq + 1 }
          : t,
      ),
    );
  }, [setTabs]);


  return { openSessionTab, updateTabStatus, reconnectTab };
}
