import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  Columns2,
  FolderOpen,
  LayoutList,
  Lock,
  Plus,
  RotateCw,
  Settings,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { api } from "./api";
import { BottomLogPanel } from "./components/BottomLogPanel";
import { GitHubAccountWidget } from "./components/GitHubAccountWidget";
import { LayoutControls } from "./components/LayoutControls";
import { SessionManagerModal } from "./components/SessionManagerModal";
import { SessionModal } from "./components/SessionModal";
import { SessionSidebar } from "./components/SessionSidebar";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { SftpPane } from "./components/SftpPane";
import { TerminalPane } from "./components/TerminalPane";
import type { AppSettings, ConnStatus, OpenTab, SessionConfig, TabMode, UpdateCheckResult } from "./types";

const DEFAULT_SIDEBAR_WIDTH = 256;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 520;
const DEFAULT_SPLIT_RATIO = 50;
const DEFAULT_BOTTOM_PANEL_HEIGHT = 200;
const MIN_BOTTOM_PANEL_HEIGHT = 110;

const LEGACY_KEYS = [
  "shellx.showManagerOnStartup",
  "shellx.customGroups",
  "shellx.backupDirty",
  "shellx.sidebarWidth",
  "shellx.showHidden",
  "shellx.localHiddenPaths",
  "shellx.sftpSplitRatio",
  "shellx.transferPanelHeight",
  "shellx.transferConcurrency",
  "shellx.transferExcludeRules",
] as const;

function buildLegacyMigrationPatch(cfg: AppSettings): Partial<AppSettings> | null {
  try {
    const patch: Partial<AppSettings> = {};
    let hasLegacy = false;

    const rawGroups = localStorage.getItem("shellx.customGroups");
    if (rawGroups && cfg.customGroups.length === 0) {
      const parsed = JSON.parse(rawGroups);
      if (Array.isArray(parsed)) {
        const groups = parsed.filter((g): g is string => typeof g === "string" && g.trim().length > 0);
        if (groups.length > 0) {
          patch.customGroups = groups;
          hasLegacy = true;
        }
      }
    }

    const rawHidden = localStorage.getItem("shellx.localHiddenPaths");
    if (rawHidden && Object.keys(cfg.localHiddenPaths).length === 0) {
      const parsed = JSON.parse(rawHidden);
      const map: Record<string, string> = {};
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") map[item.replace(/[\\/]+$/, "").toLowerCase()] = item;
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") map[k.replace(/[\\/]+$/, "").toLowerCase()] = v;
        }
      }
      if (Object.keys(map).length > 0) {
        patch.localHiddenPaths = map;
        hasLegacy = true;
      }
    }

    const rawExclude = localStorage.getItem("shellx.transferExcludeRules");
    if (rawExclude && !cfg.transferExcludeRules) {
      patch.transferExcludeRules = rawExclude;
      hasLegacy = true;
    }

    const rawConc = Number(localStorage.getItem("shellx.transferConcurrency"));
    if (Number.isInteger(rawConc) && rawConc >= 1 && rawConc <= 6 && cfg.transferConcurrency === 3 && rawConc !== 3) {
      patch.transferConcurrency = rawConc;
      hasLegacy = true;
    }

    if (localStorage.getItem("shellx.showHidden") === "false" && cfg.showHidden) {
      patch.showHidden = false;
      hasLegacy = true;
    }

    const rawSplit = Number(localStorage.getItem("shellx.sftpSplitRatio"));
    if (Number.isFinite(rawSplit) && rawSplit >= 20 && rawSplit <= 80 && cfg.sftpSplitRatio === 50 && rawSplit !== 50) {
      patch.sftpSplitRatio = rawSplit;
      hasLegacy = true;
    }

    const rawTransferH = Number(localStorage.getItem("shellx.transferPanelHeight"));
    if (Number.isFinite(rawTransferH) && rawTransferH >= 80 && rawTransferH <= 480 && cfg.transferPanelHeight === 190 && rawTransferH !== 190) {
      patch.transferPanelHeight = Math.round(rawTransferH);
      hasLegacy = true;
    }

    const rawSidebarW = Number(localStorage.getItem("shellx.sidebarWidth"));
    if (Number.isFinite(rawSidebarW) && rawSidebarW >= MIN_SIDEBAR_WIDTH && rawSidebarW <= MAX_SIDEBAR_WIDTH && cfg.sidebarWidth === DEFAULT_SIDEBAR_WIDTH && rawSidebarW !== DEFAULT_SIDEBAR_WIDTH) {
      patch.sidebarWidth = Math.round(rawSidebarW);
      hasLegacy = true;
    }

    if (localStorage.getItem("shellx.showManagerOnStartup") === "true" && !cfg.showManagerOnStartup) {
      patch.showManagerOnStartup = true;
      hasLegacy = true;
    }

    if (localStorage.getItem("shellx.backupDirty") === "true" && !cfg.backupDirty) {
      patch.backupDirty = true;
      hasLegacy = true;
    }

    return hasLegacy ? patch : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [sessions, setSessions] = useState<SessionConfig[]>([]);
  const [customGroups, setCustomGroups] = useState<string[]>([]);
  const [hasUnsyncedChanges, setHasUnsyncedChanges] = useState(false);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(DEFAULT_SIDEBAR_WIDTH);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [splitView, setSplitView] = useState(false);
  const [splitRatio, setSplitRatio] = useState<number>(DEFAULT_SPLIT_RATIO);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [bottomPanelOpen, setBottomPanelOpen] = useState(false);
  const [bottomPanelHeight, setBottomPanelHeight] = useState<number>(DEFAULT_BOTTOM_PANEL_HEIGHT);
  const [resizingBottomPanel, setResizingBottomPanel] = useState(false);
  const tabBodyRef = useRef<HTMLDivElement | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSession, setEditingSession] = useState<SessionConfig | null>(null);
  const [newSessionGroup, setNewSessionGroup] = useState<string | undefined>(undefined);
  const [showOnStartup, setShowOnStartup] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("transfer");
  const [availableUpdate, setAvailableUpdate] = useState<UpdateCheckResult | null>(null);

  const [locked, setLocked] = useState(false);
  const [unlockPw, setUnlockPw] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const handleToggleShowOnStartup = (val: boolean) => {
    setShowOnStartup(val);
    api.patchAppSettings({ showManagerOnStartup: val }).catch(console.error);
  };

  const handleSidebarResizeStart = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();

    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let latestWidth = startWidth;

    setResizingSidebar(true);
    document.body.style.cursor = "col-resize";

    const onMouseMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(MAX_SIDEBAR_WIDTH, Math.floor(window.innerWidth * 0.5));
      const upper = Math.max(MIN_SIDEBAR_WIDTH, maxWidth);
      latestWidth = Math.min(upper, Math.max(MIN_SIDEBAR_WIDTH, startWidth + (ev.clientX - startX)));
      setSidebarWidth(latestWidth);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      setResizingSidebar(false);
      api.patchAppSettings({ sidebarWidth: Math.round(latestWidth) }).catch(console.error);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const resetSidebarWidth = () => {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    api.patchAppSettings({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH }).catch(console.error);
  };

  const handleSplitResizeStart = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const container = tabBodyRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.height <= 0) return;

    setResizingSplit(true);
    document.body.style.cursor = "row-resize";

    const onMouseMove = (ev: MouseEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setSplitRatio(Math.min(80, Math.max(20, pct)));
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      setResizingSplit(false);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const resetSplitRatio = () => {
    setSplitRatio(DEFAULT_SPLIT_RATIO);
  };

  const handleBottomPanelResizeStart = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = bottomPanelHeight;

    setResizingBottomPanel(true);
    document.body.style.cursor = "row-resize";

    const onMouseMove = (ev: MouseEvent) => {
      const maxHeight = Math.max(MIN_BOTTOM_PANEL_HEIGHT, Math.floor(window.innerHeight * 0.55));
      const next = startHeight + (startY - ev.clientY);
      setBottomPanelHeight(Math.min(maxHeight, Math.max(MIN_BOTTOM_PANEL_HEIGHT, next)));
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      setResizingBottomPanel(false);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const resetBottomPanelHeight = () => {
    setBottomPanelHeight(DEFAULT_BOTTOM_PANEL_HEIGHT);
  };

  useEffect(() => {
    api
      .masterPasswordStatus()
      .then((status) => {
        if (status.enabled && !status.unlocked) {
          setLocked(true);
        } else {
          api.listSessions().then(setSessions).catch(console.error);
        }
      })
      .catch(() => {
        api.listSessions().then(setSessions).catch(console.error);
      });

    api
      .getAppSettings()
      .then(async (initialCfg) => {
        let cfg = initialCfg;
        const migrationPatch = buildLegacyMigrationPatch(cfg);
        if (migrationPatch) {
          try {
            cfg = await api.patchAppSettings(migrationPatch);
            for (const key of LEGACY_KEYS) localStorage.removeItem(key);
          } catch {
            // ignore
          }
        }
        setCustomGroups(cfg.customGroups.map((g) => g.trim()).filter(Boolean));
        setHasUnsyncedChanges(cfg.backupDirty);
        setSidebarWidth(cfg.sidebarWidth);
        setShowOnStartup(cfg.showManagerOnStartup);
        if (cfg.showManagerOnStartup) setManagerOpen(true);
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: cfg }));

        if (!cfg.autoCheckUpdate || !cfg.updateUrl.trim()) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const intervalSec = Math.max(1, cfg.updateCheckIntervalDays) * 86400;
        if (nowSec - cfg.lastUpdateCheck < intervalSec) return;
        api
          .checkForUpdates()
          .then((res) => {
            if (res.hasUpdate) setAvailableUpdate(res);
          })
          .catch(() => {});
      })
      .catch(() => {});

    let unlistenSettings: (() => void) | undefined;
    listen("app:open-settings", () => {
      setSettingsInitialTab("transfer");
      setSettingsOpen(true);
    }).then((fn) => {
      unlistenSettings = fn;
    });
    return () => {
      unlistenSettings?.();
    };
  }, []);

  const handleUnlock = async () => {
    setUnlockError(null);
    try {
      await api.unlockMasterPassword(unlockPw);
      setUnlockPw("");
      setLocked(false);
      const list = await api.listSessions();
      setSessions(list);
    } catch (e) {
      setUnlockError(String(e));
    }
  };

  const activeTab = useMemo(
    () => tabs.find((t) => t.tabId === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  const existingGroups = useMemo(() => {
    const set = new Set<string>(["默认分组", ...customGroups]);
    sessions.forEach((s) => {
      if (s.group.trim()) set.add(s.group.trim());
    });
    return Array.from(set);
  }, [sessions, customGroups]);

  const markBackupDirty = useCallback(() => {
    setHasUnsyncedChanges(true);
    api.patchAppSettings({ backupDirty: true }).catch(console.error);
  }, []);

  const clearBackupDirty = useCallback(() => {
    setHasUnsyncedChanges(false);
    api.patchAppSettings({ backupDirty: false }).catch(console.error);
  }, []);

  const handleAddGroup = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || customGroups.includes(trimmed)) return;
    const next = [...customGroups, trimmed];
    setCustomGroups(next);
    api.patchAppSettings({ customGroups: next, backupDirty: true }).catch(console.error);
    setHasUnsyncedChanges(true);
  };

  const handleDeleteGroup = (group: string) => {
    if (!customGroups.includes(group)) return;
    const next = customGroups.filter((g) => g !== group);
    setCustomGroups(next);
    api.patchAppSettings({ customGroups: next, backupDirty: true }).catch(console.error);
    setHasUnsyncedChanges(true);
  };

  const openNewSessionModal = (group?: string) => {
    setEditingSession(null);
    setNewSessionGroup(group);
    setModalOpen(true);
  };

  const handleGitHubRestored = (restoredSessions: SessionConfig[], restoredGroups: string[]) => {
    setSessions(restoredSessions);
    const cleaned = restoredGroups.map((g) => g.trim()).filter(Boolean);
    setCustomGroups(cleaned);
    setHasUnsyncedChanges(false);
    api.patchAppSettings({ customGroups: cleaned, backupDirty: false }).catch(console.error);
  };

  const openSessionTab = useCallback((session: SessionConfig, forceNew = false) => {
    if (!forceNew) {
      const existing = tabs.find((t) => t.session.id === session.id);
      if (existing) {
        setActiveTabId(existing.tabId);
        return;
      }
    }
    const tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const initialMode: TabMode =
      session.protocol === "ftp" ? "sftp" : session.defaultMode || "shell";
    const newTab: OpenTab = {
      tabId,
      session,
      mode: initialMode,
      status: "connecting",
      sftpActivated: initialMode === "sftp",
      connectSeq: 1,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(tabId);
  }, [tabs]);

  const switchMode = useCallback((tabId: string, mode: TabMode) => {
    setSplitView(false);
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, mode, sftpActivated: t.sftpActivated || mode === "sftp" }
          : t,
      ),
    );
  }, []);

  const toggleSplitView = useCallback(() => {
    setSplitView((prev) => {
      const next = !prev;
      if (next && activeTabId) {
        setTabs((tabsPrev) =>
          tabsPrev.map((t) =>
            t.tabId === activeTabId && !t.sftpActivated
              ? { ...t, sftpActivated: true }
              : t,
          ),
        );
      }
      return next;
    });
  }, [activeTabId]);

  useEffect(() => {
    if (!splitView || !activeTab || activeTab.sftpActivated) return;
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === activeTab.tabId ? { ...t, sftpActivated: true } : t,
      ),
    );
  }, [splitView, activeTab]);

  const closeTab = async (tabId: string) => {
    const target = tabs.find((t) => t.tabId === tabId);
    if (target?.session.protocol === "ftp") {
      api.ftpDisconnect(tabId).catch(() => {});
    } else {
      api.sshDisconnect(tabId).catch(() => {});
    }
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.tabId === tabId);
      const next = prev.filter((t) => t.tabId !== tabId);
      if (activeTabId === tabId) {
        const fallback = next[Math.min(idx, next.length - 1)]?.tabId ?? null;
        setActiveTabId(fallback);
      }
      return next;
    });
  };

  const updateTabStatus = useCallback((tabId: string, status: ConnStatus, error?: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, status, error } : t)),
    );
  }, []);

  const reconnectTab = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, status: "connecting", error: undefined, connectSeq: t.connectSeq + 1 }
          : t,
      ),
    );
  }, []);

  // F5 => refresh active pane/session without reloading WebView; Alt+1/2/O shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F5") {
        e.preventDefault();
        if (locked) return;
        if (activeTab) {
          if (activeTab.mode === "sftp") {
            window.dispatchEvent(
              new CustomEvent("shellx:refresh-sftp", { detail: { tabId: activeTab.tabId } }),
            );
          } else if (activeTab.status === "disconnected") {
            reconnectTab(activeTab.tabId);
          }
        } else {
          api.listSessions().then(setSessions).catch(console.error);
        }
        return;
      }
      if (!e.altKey) return;
      const lowerKey = e.key.toLowerCase();
      if (lowerKey === "o") {
        e.preventDefault();
        setManagerOpen((v) => !v);
        return;
      }
      if (lowerKey === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
        return;
      }
      if (lowerKey === "l") {
        e.preventDefault();
        setBottomPanelOpen((v) => !v);
        return;
      }
      if (!activeTabId) return;
      if (e.key === "1") {
        e.preventDefault();
        switchMode(activeTabId, "shell");
      } else if (e.key === "2") {
        e.preventDefault();
        switchMode(activeTabId, "sftp");
      } else if (e.key === "3" && activeTab?.session.protocol !== "ftp") {
        e.preventDefault();
        toggleSplitView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, activeTabId, locked, switchMode, toggleSplitView, reconnectTab]);

  const handleSaveSession = async (session: SessionConfig, connectNow: boolean) => {
    const updated = await api.upsertSession(session);
    setSessions(updated);
    markBackupDirty();
    setModalOpen(false);
    setEditingSession(null);
    setNewSessionGroup(undefined);

    const saved =
      updated.find((s) => s.id === session.id) ?? updated[updated.length - 1] ?? session;

    // Sync updated properties to any already-open tabs for this session
    if (saved.id) {
      setTabs((prev) =>
        prev.map((t) => (t.session.id === saved.id ? { ...t, session: saved } : t)),
      );
    }

    if (connectNow) {
      openSessionTab(saved);
    }
  };

  const handleRenameSession = async (session: SessionConfig, newName: string) => {
    const updatedSession: SessionConfig = { ...session, name: newName };
    const updated = await api.upsertSession(updatedSession);
    setSessions(updated);
    markBackupDirty();
    setTabs((prev) =>
      prev.map((t) => (t.session.id === session.id ? { ...t, session: updatedSession } : t)),
    );
  };

  const handleDuplicate = async (session: SessionConfig) => {
    const copy: SessionConfig = {
      ...session,
      id: "",
      name: `${session.name} (副本)`,
    };
    const updated = await api.upsertSession(copy);
    setSessions(updated);
    markBackupDirty();
  };

  const handleDelete = async (session: SessionConfig) => {
    const confirmed = await ask(`确定删除会话「${session.name}」吗？`, {
      title: "确认删除",
      kind: "warning",
      okLabel: "删除",
      cancelLabel: "取消",
    });
    if (!confirmed) return;
    const updated = await api.deleteSession(session.id);
    setSessions(updated);
    markBackupDirty();
  };

  return (
    <div className="app-frame">
      <header className="top-toolbar">
        <div className="toolbar-group">
          <button
            className="toolbar-btn"
            onClick={() => setManagerOpen(true)}
            title="会话管理窗口 (Alt+O)"
          >
            <LayoutList size={15} />
            <span>会话管理</span>
          </button>
          <button
            className="toolbar-btn"
            onClick={() => openNewSessionModal()}
            title="新建连接"
          >
            <Plus size={15} />
            <span>新建</span>
          </button>

          <span className="toolbar-sep" />

          <button
            className="toolbar-btn"
            onClick={() => {
              setSettingsInitialTab("transfer");
              setSettingsOpen(true);
            }}
            title="传输并发、过滤规则、日志、主控密码与自动更新设置"
          >
            <Settings size={15} />
            <span>设置</span>
          </button>

          {availableUpdate && (
            <button
              className="update-badge-btn"
              onClick={() => {
                setSettingsInitialTab("update");
                setSettingsOpen(true);
              }}
              title="点击查看新版本详情"
            >
              发现新版本 v{availableUpdate.latestVersion}
            </button>
          )}
        </div>

        <div className="toolbar-right">
          <div className="toolbar-hint">
            <span>Alt+O 会话管理</span>
            <span>·</span>
            <span>Alt+1/2/3 切换视图</span>
          </div>
          <span className="toolbar-sep" />
          <LayoutControls
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            splitView={splitView && activeTab?.session.protocol !== "ftp"}
            splitDisabled={!activeTab || activeTab.session.protocol === "ftp"}
            onToggleSplitView={toggleSplitView}
            bottomPanelOpen={bottomPanelOpen}
            onToggleBottomPanel={() => setBottomPanelOpen((v) => !v)}
          />
        </div>
      </header>

      <div className="app-shell">
        {sidebarOpen && (
          <>
            <SessionSidebar
              width={sidebarWidth}
              sessions={sessions}
              customGroups={customGroups}
              onConnect={(s) => openSessionTab(s, false)}
              onConnectNewTab={(s) => openSessionTab(s, true)}
              onEdit={(s) => {
                setEditingSession(s);
                setNewSessionGroup(undefined);
                setModalOpen(true);
              }}
              onRename={handleRenameSession}
              onDuplicate={handleDuplicate}
              onDelete={handleDelete}
              onAddGroup={handleAddGroup}
              onDeleteGroup={handleDeleteGroup}
              onAddSession={openNewSessionModal}
            />
            <div
              className={`sidebar-splitter ${resizingSidebar ? "active" : ""}`}
              onMouseDown={handleSidebarResizeStart}
              onDoubleClick={resetSidebarWidth}
              title="拖动调整左侧目录宽度，双击恢复默认宽度"
            />
          </>
        )}

        <main className="workspace">
          <div className="workspace-main">
          <div className="tab-bar">
            {tabs.map((tab) => (
              <div
                key={tab.tabId}
                className={`host-tab ${tab.tabId === activeTabId ? "active" : ""}`}
                onClick={() => setActiveTabId(tab.tabId)}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(tab.tabId);
                  }
                }}
              >
                <span className={`status-dot ${tab.status}`} />
                <span className="host-tab-title">{tab.session.name}</span>
                <button
                  className="icon-btn"
                  style={{ width: 18, height: 18 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.tabId);
                  }}
                  title="关闭标签"
                >
                  <X size={12} />
                </button>
              </div>
            ))}

            <button
              className="icon-btn"
              onClick={() => setManagerOpen(true)}
              title="打开会话 (Alt+O)"
            >
              <Plus size={15} />
            </button>
          </div>

        {activeTab ? (
          <>
            <div className="mode-bar">
              <div className="mode-switch">
                {activeTab.session.protocol !== "ftp" && (
                  <button
                    className={`mode-btn ${!splitView && activeTab.mode === "shell" ? "active" : ""}`}
                    onClick={() => switchMode(activeTab.tabId, "shell")}
                    title="切换到 SSH 终端 (Alt+1)"
                  >
                    <TerminalIcon size={14} />
                    Shell 终端
                  </button>
                )}
                <button
                  className={`mode-btn ${!splitView && activeTab.mode === "sftp" ? "active" : ""}`}
                  onClick={() => switchMode(activeTab.tabId, "sftp")}
                  title="切换到文件管理 (Alt+2)"
                >
                  <FolderOpen size={14} />
                  {activeTab.session.protocol === "ftp" ? "FTP 文件" : "SFTP 文件"}
                </button>
                {activeTab.session.protocol !== "ftp" && (
                  <button
                    className={`mode-btn ${splitView ? "active" : ""}`}
                    onClick={toggleSplitView}
                    title="同时显示 Shell 与 SFTP (Alt+3)"
                  >
                    <Columns2 size={14} />
                    分屏
                  </button>
                )}
              </div>

              <div className="mode-info">
                <span className="mode-host">
                  {activeTab.session.username}@{activeTab.session.host}:{activeTab.session.port}
                </span>
                <button
                  className="btn btn-sm"
                  onClick={() => reconnectTab(activeTab.tabId)}
                  title="重新连接当前会话"
                >
                  <RotateCw size={12} />
                  重连
                </button>
              </div>
            </div>

            <div className="tab-body" ref={tabBodyRef}>
              {tabs.map((tab) => {
                const isActive = tab.tabId === activeTabId;
                const isSplit = splitView && tab.session.protocol !== "ftp";
                const showTerminal = isActive && (isSplit || tab.mode === "shell");
                const showSftp = isActive && (isSplit || tab.mode === "sftp");
                return (
                  <div
                    key={tab.tabId}
                    className={`pane-slot ${isActive ? "" : "hidden"} ${isSplit ? "split-mode" : ""}`}
                  >
                    {tab.session.protocol !== "ftp" && (
                      <div
                        key="terminal"
                        className="pane-host"
                        style={
                          isSplit
                            ? { flex: `0 0 ${splitRatio}%` }
                            : { display: showTerminal ? "flex" : "none" }
                        }
                      >
                        <TerminalPane
                          tabId={tab.tabId}
                          session={tab.session}
                          visible={showTerminal}
                          status={tab.status}
                          error={tab.error}
                          connectSeq={tab.connectSeq}
                          onStatusChange={(s, err) => updateTabStatus(tab.tabId, s, err)}
                          onReconnect={() => reconnectTab(tab.tabId)}
                        />
                      </div>
                    )}
                    {isSplit && (
                      <div
                        key="divider"
                        className={`pane-split-divider ${resizingSplit ? "active" : ""}`}
                        onMouseDown={handleSplitResizeStart}
                        onDoubleClick={resetSplitRatio}
                        title="拖动调整 Shell 与 SFTP 比例，双击恢复 50/50"
                      />
                    )}
                    <div
                      key="sftp"
                      className="pane-host"
                      style={
                        isSplit
                          ? { flex: "1 1 0%" }
                          : { display: showSftp ? "flex" : "none" }
                      }
                    >
                      <SftpPane
                        tabId={tab.tabId}
                        session={tab.session}
                        visible={showSftp}
                        activated={tab.sftpActivated}
                        status={tab.status}
                        error={tab.error}
                        connectSeq={tab.connectSeq}
                        onStatusChange={(s, err) => updateTabStatus(tab.tabId, s, err)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <div className="empty-state">
            <h2>ShellX · SSH &amp; SFTP 工作台</h2>
            <p>
              在左侧双击已有会话即可连接；连接后在顶部标签内一键切换 <strong>Shell 终端</strong> 与{" "}
              <strong>SFTP 双栏文件传输</strong>（快捷键 <code>Alt+1</code> / <code>Alt+2</code>）。
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn" onClick={() => setManagerOpen(true)}>
                <LayoutList size={14} />
                会话管理 (Alt+O)
              </button>
              <button
                className="btn btn-primary"
                onClick={() => openNewSessionModal()}
              >
                <Plus size={14} />
                新建连接
              </button>
            </div>
          </div>
        )}
          </div>

          {bottomPanelOpen && (
            <>
              <div
                className={`bottom-panel-splitter ${resizingBottomPanel ? "active" : ""}`}
                onMouseDown={handleBottomPanelResizeStart}
                onDoubleClick={resetBottomPanelHeight}
                title="拖动调整日志面板高度，双击恢复默认高度"
              />
              <BottomLogPanel
                height={bottomPanelHeight}
                onClose={() => setBottomPanelOpen(false)}
              />
            </>
          )}
        </main>
      </div>

      {managerOpen && (
        <SessionManagerModal
          sessions={sessions}
          showOnStartup={showOnStartup}
          onToggleShowOnStartup={handleToggleShowOnStartup}
          onClose={() => setManagerOpen(false)}
          onConnect={(s) => openSessionTab(s, false)}
          onAdd={() => openNewSessionModal()}
          onEdit={(s) => {
            setEditingSession(s);
            setNewSessionGroup(undefined);
            setModalOpen(true);
          }}
          onDuplicate={handleDuplicate}
          onDelete={handleDelete}
        />
      )}

      {modalOpen && (
        <SessionModal
          initial={editingSession}
          defaultGroup={newSessionGroup}
          existingGroups={existingGroups}
          onClose={() => {
            setModalOpen(false);
            setEditingSession(null);
            setNewSessionGroup(undefined);
          }}
          onSave={handleSaveSession}
        />
      )}

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        initialUpdateResult={availableUpdate}
        onClose={() => setSettingsOpen(false)}
        onUpdateFound={(res) => setAvailableUpdate(res)}
      />

      {!locked && (
        <GitHubAccountWidget
          customGroups={customGroups}
          hasUnsyncedChanges={hasUnsyncedChanges}
          onBackedUp={clearBackupDirty}
          onRestored={handleGitHubRestored}
        />
      )}

      {locked && (
        <div className="modal-backdrop" style={{ zIndex: 200 }}>
          <div className="modal" style={{ width: 380 }}>
            <div className="modal-header">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Lock size={15} />
                输入主控密码解锁
              </span>
            </div>
            <div className="modal-body">
              <div className="form-field">
                <label>主控密码</label>
                <input
                  type="password"
                  value={unlockPw}
                  onChange={(e) => setUnlockPw(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleUnlock();
                  }}
                  placeholder="请输入主控密码"
                  autoFocus
                />
              </div>
              {unlockError && <div className="settings-notice err">{unlockError}</div>}
            </div>
            <div className="modal-footer">
              <button className="btn btn-primary" onClick={handleUnlock}>
                解锁
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
