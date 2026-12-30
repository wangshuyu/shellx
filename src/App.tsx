import { TabBar } from "./tabs/TabBar";
import { tabItems, planClose } from "./tabs/tabItems";
import { useRecentTabs } from "./tabs/useRecentTabs";
import { createSessionTab, JUMP_ID, SETTINGS_TAB_ID, MANAGER_TAB_ID } from "./tabs/model";
import { useSessionTabs, releaseTab } from "./tabs/useSessionTabs";
import { useTerminalSplits } from "./tabs/useTerminalSplits";
import { SessionPanes } from "./tabs/SessionPanes";
import { guardClose, transferring, whenTransfersFinish } from "./activeTransfers";
import type { Gateway, JumpSession } from "./components/JumpDirectory";
import { compareGroups, DEFAULT_GROUP, toggleFavorite, type SessionDrop } from "./sessionFolders";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  MonitorCog,
  Lock,
  Plus,
  Settings,
  SquarePlus,
  Terminal as TerminalIcon,
} from "lucide-react";
import { api } from "./api";
import { BottomLogPanel } from "./components/BottomLogPanel";
import { GitHubAccountWidget } from "./components/GitHubAccountWidget";
import { LayoutControls } from "./components/LayoutControls";
import { confirmDeleteGroup, GroupManager, type GroupAction, type GroupManagerAction } from "./components/GroupManager";
import { promptForm } from "./components/Prompt";
import { SessionModal } from "./components/SessionModal";
import { SessionSidebar } from "./components/SessionSidebar";
import type { SettingsTab } from "./components/SettingsPane";
import type { AppSettings, GitHubRestoreResult, ConnStatus, OpenTab, SessionConfig, UpdateCheckResult } from "./types";

const SettingsPane = lazy(() => import("./components/SettingsPane").then(m => ({ default: m.SettingsPane })));
const SessionManagerPane = lazy(() => import("./components/SessionManagerPane").then(m => ({ default: m.SessionManagerPane })));
const JumpServerPane = memo(lazy(() => import("./components/JumpServerPane").then(m => ({ default: m.JumpServerPane }))));
const JumpHome = lazy(() => import("./components/JumpHome").then(m => ({ default: m.JumpHome })));

const DEFAULT_SIDEBAR_WIDTH = 256;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 520;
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
  const [groupAction, setGroupAction] = useState<GroupManagerAction | null>(null);
  const [windowMaximized, setWindowMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let frame = 0;
    const sync = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        win.isMaximized().then(setWindowMaximized).catch(() => {});
      });
    };
    sync();
    const subscription = win.onResized(sync);
    return () => {
      cancelAnimationFrame(frame);
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, []);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [favoriteAssetNames, setFavoriteAssetNames] = useState<Record<string,string>>({});
  const persistFavorites = (patch: Partial<Pick<AppSettings, "favorites" | "favoriteAssetNames">>) => {
    const changedAt = Math.floor(Date.now() / 1000);
    setBackupChanges({ changedAt });
    api.patchAppSettings({ ...patch, backupDirty: true, groupsUpdatedAt: changedAt }).catch(console.error);
  };
  const saveFavoriteNames = (names: Record<string,string>) => {
    setFavoriteAssetNames(names);
    persistFavorites({ favoriteAssetNames: names });
  };
  const saveFavorites = (next: string[]) => {
    setFavorites(next);
    persistFavorites({ favorites: next });
  };
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const saveCollapsedGroups = (next: string[]) => {
    setCollapsedGroups(next);
    api.patchAppSettings({ collapsedGroups: next }).catch(console.error);
  };
  const [customGroups, setCustomGroups] = useState<string[]>([]);
  const [backupChanges, setBackupChanges] = useState<{ changedAt?: number } | null>();
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(DEFAULT_SIDEBAR_WIDTH);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [bottomPanelOpen, setBottomPanelOpen] = useState(false);
  const [bottomPanelHeight, setBottomPanelHeight] = useState<number>(DEFAULT_BOTTOM_PANEL_HEIGHT);
  const [resizingBottomPanel, setResizingBottomPanel] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSession, setEditingSession] = useState<SessionConfig | null>(null);
  const [newSessionGroup, setNewSessionGroup] = useState<string | undefined>(undefined);
  const [showOnStartup, setShowOnStartup] = useState(false);
  const [jumpSessions, setJumpSessions] = useState<JumpSession[]>([]);
  const [jumpStatuses, setJumpStatuses] = useState(new Map<JumpSession, ConnStatus>());
  const updateJumpStatus = useCallback((session: JumpSession, status?: ConnStatus) => {
    setJumpStatuses(prev => {
      if (prev.get(session) === status) return prev;
      const next = new Map(prev);
      if (status) next.set(session, status);
      else next.delete(session);
      return next;
    });
  }, []);
  const [gateway, setGateway] = useState<Gateway | null>(null);
  const jumpOpen = !!gateway;
  const gateways = sessions.filter(s => s.protocol === "jumpserver");
  const [managerTabOpen, setManagerTabOpen] = useState(false);
  const [settingsTabOpen, setSettingsTabOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState<SettingsTab>("general");
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const availableUpdate = updateResult?.hasUpdate ? updateResult : null;

  const [locked, setLocked] = useState<boolean | null>(null);
  const [protectedMode, setProtectedMode] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [recovery, setRecovery] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [idleMinutes, setIdleMinutes] = useState(0);
  const lockEpoch = useRef(0);
  const [unlockPw, setUnlockPw] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const handleToggleShowOnStartup = (val: boolean) => {
    setShowOnStartup(val);
    api.patchAppSettings({ showManagerOnStartup: val }).catch(console.error);
  };

  const openManagerTab = useCallback(() => {
    setManagerTabOpen(true);
    setActiveTabId(MANAGER_TAB_ID);
  }, []);

  const openSettingsTab = useCallback((category?: SettingsTab) => {
    if (category) setSettingsCategory(category);
    setSettingsTabOpen(true);
    setActiveTabId(SETTINGS_TAB_ID);
  }, []);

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
        setProtectedMode(status.enabled);
        if (status.enabled && !status.unlocked) {
          setLocked(true);
        } else {
          setLocked(false);
          api.listSessions().then(setSessions).catch(console.error);
        }
      })
      .catch((error) => {
        setLocked(true);
        setUnlockError(String(error));
      });

    api
      .getAppSettings()
      .then(async (initialCfg) => {
        let cfg = initialCfg;
        setIdleMinutes(initialCfg.idleLockMinutes);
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
        setBackupChanges(cfg.backupDirty ? {} : null);
        setSidebarWidth(cfg.sidebarWidth);
        setCollapsedGroups(cfg.collapsedGroups ?? []);
        setFavoriteAssetNames(cfg.favoriteAssetNames ?? {});
        setFavorites(cfg.favorites ?? []);
        setShowOnStartup(cfg.showManagerOnStartup);
        if (cfg.showManagerOnStartup) {
          setManagerTabOpen(true);
          setActiveTabId(MANAGER_TAB_ID);
        }
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: cfg }));

        if (!cfg.autoCheckUpdate) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const intervalSec = Math.max(1, cfg.updateCheckIntervalDays) * 86400;
        if (nowSec - cfg.lastUpdateCheck < intervalSec) return;
        api
          .checkForUpdates()
          .then(setUpdateResult)
          .catch(() => {});
      })
      .catch(() => setBackupChanges(null));

    const unlistenSettings = listen("app:open-settings", () => {
      setSettingsCategory("general");
      setSettingsTabOpen(true);
      setActiveTabId(SETTINGS_TAB_ID);
    });
    return () => {
      void unlistenSettings.then(stop => stop());
    };
  }, []);

  useEffect(() => {
    const refresh = () => void api.masterPasswordStatus().then(status => setProtectedMode(status.enabled));
    const lock = () => {
      lockEpoch.current++;
      document.documentElement.dataset.locked = "true";
      document.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach(dialog => dialog.close());
      setLocked(true);
      setUnlockPw(""); setUnlockError(null); setRecovery(""); setRecovering(false);
      setModalOpen(false); setEditingSession(null); setGroupAction(null);
      const clear = (s: SessionConfig) => ({ ...s, password: undefined, passphrase: undefined });
      setSessions([]);
      setTabs(items => items.map(t => ({ ...t, session: clear(t.session) })));
      setGateway(g => g && ({ ...g, config: clear(g.config) }));
    };
    const changed = (e: Event) => setIdleMinutes((e as CustomEvent<AppSettings>).detail.idleLockMinutes);
    const listeners = [
      listen("app:locked", lock),
      listen("app:confirm-quit", () => {
        if (document.documentElement.dataset.locked) {
          void message("仍有传输任务，请先解锁再退出。");
          return;
        }
        void whenTransfersFinish("退出", promptForm, api.quitWorkspace).catch(e => message(String(e)));
      }),
    ];
    window.addEventListener("shellx:master-changed", refresh);
    window.addEventListener("shellx:settings-changed", changed);
    return () => {
      listeners.forEach(p => void p.then(stop => stop()));
      window.removeEventListener("shellx:master-changed", refresh);
      window.removeEventListener("shellx:settings-changed", changed);
    };
  }, []);

  useEffect(() => {
    if (locked) document.documentElement.dataset.locked = "true";
    if (locked !== false) return;
    delete document.documentElement.dataset.locked;
    window.dispatchEvent(new Event("shellx:unlocked"));
    if (!protectedMode) return;
    let timer: number | undefined;
    const reset = () => {
      if (!idleMinutes) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => void api.lockWorkspace(), idleMinutes * 60000);
    };
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.code === "KeyL") {
        event.preventDefault();
        void api.lockWorkspace();
      } else reset();
    };
    reset();
    window.addEventListener("keydown", shortcut, true);
    window.addEventListener("pointermove", reset);
    window.addEventListener("pointerdown", reset);
    window.addEventListener("wheel", reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", shortcut, true);
      window.removeEventListener("pointermove", reset);
      window.removeEventListener("pointerdown", reset);
      window.removeEventListener("wheel", reset);
    };
  }, [locked, protectedMode, idleMinutes]);

  const handleUnlock = async () => {
    if (unlockBusy) return;
    const epoch = lockEpoch.current;
    setUnlockBusy(true);
    setUnlockError(null);
    try {
      if (recovering) await api.recoverMasterPassword(recovery, unlockPw);
      else await api.unlockMasterPassword(unlockPw);
      const list = await api.listSessions();
      if (epoch !== lockEpoch.current) return;
      setUnlockPw(""); setRecovery(""); setRecovering(false);
      setProtectedMode(true);
      setSessions(list);
      const credentials = (s: SessionConfig) => {
        const saved = list.find(v => v.id === s.id && v.host === s.host && v.port === s.port &&
          v.protocol === s.protocol && v.username === s.username);
        return saved ? { ...s, password: saved.password, passphrase: saved.passphrase } : s;
      };
      setTabs(items => items.map(t => ({ ...t, session: credentials(t.session) })));
      setGateway(g => g && ({ ...g, config: credentials(g.config) }));
      setLocked(false);
    } catch (e) {
      setUnlockError(String(e));
    } finally {
      setUnlockBusy(false);
    }
  };

  const isSettingsActive = settingsTabOpen && activeTabId === SETTINGS_TAB_ID;
  const isManagerActive = managerTabOpen && activeTabId === MANAGER_TAB_ID;
  const jumpAsset = jumpSessions.find(s => JUMP_ID + s.id === activeTabId);
  const preparingActive = tabs.some(t => t.tabId === activeTabId && t.preparing);
  const showGatewayLogin = activeTabId === JUMP_ID || (preparingActive && !gateway?.apiId && !gateway?.web);
  const isJumpActive = jumpOpen && (showGatewayLogin || !!jumpAsset);
  const [directPrompt, setDirectPrompt] = useState(false);
  const [background, setBackground] = useState(document.hidden);
  useEffect(() => {
    const changed = () => setBackground(document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const jumpHidden = background || directPrompt || modalOpen || resizingSidebar || locked !== false;
  const showJumpDirectory = useCallback(() => {
    setSidebarOpen(true);
    setActiveTabId(current => {
      if (!gateway?.apiId || !jumpSessions.length) return JUMP_ID;
      return jumpSessions.some(s => JUMP_ID + s.id === current) ? current : JUMP_ID + jumpSessions[jumpSessions.length - 1].id;
    });
  }, [gateway?.apiId, jumpSessions]);

  const closeJump = () => {
    setGateway(null);
    if (isJumpActive) setActiveTabId(tabs[tabs.length - 1]?.tabId ?? (managerTabOpen ? MANAGER_TAB_ID : settingsTabOpen ? SETTINGS_TAB_ID : null));
  };
  const isSpecialTabActive = isJumpActive || isSettingsActive || isManagerActive;

  const activeTab = useMemo(
    () => (isSpecialTabActive ? null : (tabs.find((t) => !t.preparing && t.tabId === activeTabId) ?? null)),
    [tabs, activeTabId, isSpecialTabActive],
  );

  const existingGroups = useMemo(() => {
    const set = new Set<string>([DEFAULT_GROUP, ...customGroups]);
    sessions.forEach((s) => {
      if (s.group.trim()) set.add(s.group.trim());
    });
    return Array.from(set).sort(compareGroups);
  }, [sessions, customGroups]);

  const markBackupDirty = useCallback(() => {
    setBackupChanges({ changedAt: Math.floor(Date.now() / 1000) });
    api.patchAppSettings({ backupDirty: true }).catch(console.error);
  }, []);

  const clearBackupDirty = useCallback(() => {
    setBackupChanges(null);
    api.patchAppSettings({ backupDirty: false }).catch(console.error);
  }, []);

  const handleGroupChange = async (oldName: string | null, newName: string | null) => {
    const groups = await api.changeGroup(oldName, newName);
    setCustomGroups(groups);
    setBackupChanges({ changedAt: Math.floor(Date.now() / 1000) });
    if (oldName) {
      if (collapsedGroups.includes(oldName)) {
        saveCollapsedGroups(collapsedGroups.flatMap(name => name === oldName ? (newName ? [newName] : []) : [name]));
      }
      const move = (s: SessionConfig) =>
        s.group.trim() === oldName ? { ...s, group: newName ?? DEFAULT_GROUP } : s;
      setSessions((prev) => prev.map(move));
      setTabs((prev) => prev.map((tab) =>
        tab.session.group.trim() === oldName ? { ...tab, session: move(tab.session) } : tab,
      ));
    }
  };

  const handleManageGroups = async (action: GroupAction) => {
    if (action.kind === "delete") {
      const count = sessions.filter((s) => (s.group.trim() || DEFAULT_GROUP) === action.group).length;
      if (!(await confirmDeleteGroup(action.group, count))) return;
      await handleGroupChange(action.group, null);
      return;
    }
    setGroupAction(action);
  };

  const openNewSessionModal = (group?: string) => {
    setEditingSession(null);
    setNewSessionGroup(group);
    setModalOpen(true);
  };

  const handleGitHubRestored = (result: GitHubRestoreResult) => {
    setSessions(result.sessions);
    setCustomGroups(result.customGroups.map(g => g.trim()).filter(Boolean));
    setFavorites(result.favorites);
    setFavoriteAssetNames(result.favoriteAssetNames);
    setBackupChanges(result.keptLocalFavorites ? { changedAt: Math.floor(Date.now() / 1000) } : null);
  };

  const addGateway = (group?: string) => {
    setEditingSession({id:"", name:"", group:group || "堡垒机", protocol:"jumpserver", authType:"password",
      host:gateways.length ? "" : "192.168.5.176", port:443, username:"", defaultMode:"shell"});
    setModalOpen(true);
  };

  const openGateway = useCallback((config: SessionConfig, options: { fresh?: boolean; test?: boolean; favoriteAssetKey?: string } = {}) => {
    const { fresh = false, test = false, favoriteAssetKey } = options;
    if (!fresh && gateway && !gateway.test && gateway.config.id === config.id && config.id) {
      if (favoriteAssetKey) {
        setGateway({ ...gateway, deferred: false, reopenAsset: { key: favoriteAssetKey } });
        setSidebarOpen(true);
        setActiveTabId(JUMP_ID);
      } else showJumpDirectory();
      return true;
    }
    if (jumpSessions.length) {
      void message("请先关闭已连接的资产标签，再切换或重新登录堡垒机。");
      return false;
    }
    let origin: string;
    try { origin = new URL("https://" + config.host + ":" + config.port).origin; }
    catch { void message("堡垒机地址无效，请编辑会话"); return false; }
    setGateway({config, origin, profile: fresh || !config.id ? crypto.randomUUID() : config.id,
      deferred: !favoriteAssetKey && !fresh && !test && !!config.id && !!config.jump?.autoLogin && !!config.password,
      test, favoriteAssetKey, temporary: test || fresh || !config.id});
    setSidebarOpen(true);
    setActiveTabId(JUMP_ID);
    return true;
  }, [gateway, jumpSessions.length, showJumpDirectory]);

  const connections = useSessionTabs({
    tabs, setTabs, setActiveTabId, setSessions, markBackupDirty, openGateway,
  });
  const { openSessionTab, reconnectTab } = connections;
  const splits = useTerminalSplits(tabs, setTabs, activeTab, activeTabId, setActiveTabId);
  const { splitView, switchMode, reconnectSplitPane, toggleSplitView } = splits;

  const items = tabItems({ tabs, gateway, jumpSessions, jumpStatuses, managerTabOpen, settingsTabOpen });
  const recent = useRecentTabs(sessions, locked === false && !modalOpen && !groupAction, async target => {
    if (target.kind === "manager") { openManagerTab(); return true; }
    if (target.kind === "settings") { openSettingsTab(); return true; }
    const session = sessions.find(s => s.id === target.id);
    if (!session) return false;
    if (target.kind === "gateway") {
      return openGateway(session, { favoriteAssetKey: target.assetKey });
    }
    const peerId = target.layout.split?.sessionId;
    const peer = peerId ? sessions.find(s => s.id === peerId && s.protocol === "ssh") : undefined;
    const opened = await openSessionTab(session, true, undefined, target.layout, peer);
    return !!opened;
  });

  const workspace = useRef({ tabs, items, jumpSessions, activeTabId, jumpAsset, gateway });
  useLayoutEffect(() => {
    workspace.current = { tabs, items, jumpSessions, activeTabId, jumpAsset, gateway };
  });
  const closeTabs = async (ids: string[], keep?: string) => {
    const decision = await guardClose(ids, promptForm);
    if (decision === "cancel" || document.documentElement.dataset.locked) return;
    const { tabs, items, jumpSessions, activeTabId, jumpAsset, gateway } = workspace.current;
    const exists = (id: string) => items.some(item => item.id === id) || (id === JUMP_ID && !!gateway);
    ids = ids.filter(exists);
    if (keep && !exists(keep)) keep = undefined;
    const retained = new Set(ids.filter(transferring));
    const keepGateway = jumpSessions.some(s => !ids.includes(JUMP_ID + s.id)) ||
      tabs.some(t => t.preparing && !ids.includes(t.tabId));
    const { closing, closed } = planClose(items, ids, retained, keepGateway);
    if (!closing.size) {
      if (!keep && activeTabId && retained.has(activeTabId)) {
        const other = tabs.find(t => t.tabId !== activeTabId);
        if (other) setActiveTabId(other.tabId);
        else openManagerTab();
      }
      return;
    }
    recent.remember(closed, activeTabId);
    for (const tab of tabs) if (closing.has(tab.tabId)) releaseTab(tab);
    setTabs(prev => prev.filter(t => !closing.has(t.tabId)));
    setJumpSessions(prev => prev.filter(s => !closing.has(JUMP_ID + s.id)));
    if (closing.has(MANAGER_TAB_ID)) setManagerTabOpen(false);
    if (closing.has(SETTINGS_TAB_ID)) setSettingsTabOpen(false);
    if (closing.has(JUMP_ID)) setGateway(null);
    if (keep) setActiveTabId(keep);
    else if (activeTabId && closing.has(activeTabId)) {
      const index = items.findIndex(item => item.id === activeTabId);
      const remaining = items.filter(item => !closing.has(item.id));
      const next = remaining[Math.min(index, remaining.length - 1)];
      if (jumpAsset && jumpSessions.length === 1 && !closing.has(JUMP_ID)) {
        setActiveTabId(JUMP_ID);
        setSidebarOpen(true);
      } else setActiveTabId(next?.id ?? null);
    }
  };

  // F5 => refresh active pane/session without reloading WebView; Alt+1/2/O shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (locked !== false) { if (e.key === "F5") e.preventDefault(); return; }
      if (groupAction || document.querySelector("dialog[open]")) return;
      if (e.key === "F5") {
        e.preventDefault();
        if (locked) return;
        if (activeTab) {
          if (activeTab.mode === "sftp" || splitView) {
            window.dispatchEvent(
              new CustomEvent("shellx:refresh-sftp", { detail: { tabId: activeTab.tabId } }),
            );
          } else {
            if (activeTab.status === "disconnected") {
              reconnectTab(activeTab.tabId);
            }
            if (activeTab.split?.status === "disconnected") {
              reconnectSplitPane(activeTab.tabId);
            }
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
        openManagerTab();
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
      if (e.key === "1" && activeTab?.session.protocol !== "ftp") {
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
  }, [activeTab, activeTabId, groupAction, locked, openManagerTab, switchMode, toggleSplitView, reconnectTab, reconnectSplitPane, splitView]);

  const handleSaveSession = async (session: SessionConfig, connectNow: boolean, once?: string) => {
    if (jumpSessions.length && (gateway?.test || session.id === gateway?.config.id || (connectNow && session.protocol === "jumpserver"))) {
      throw new Error("请先关闭资产标签，再更改或切换堡垒机。");
    }
    const updated = await api.upsertSession(session);
    setSessions(updated);
    markBackupDirty();
    setModalOpen(false);
    setEditingSession(null);
    setNewSessionGroup(undefined);

    const saved =
      updated.find((s) => s.id === session.id) ?? updated[updated.length - 1] ?? session;

    if (gateway && (saved.id === gateway.config.id || (!gateway.config.id && saved.protocol === "jumpserver"))) closeJump();
    if (saved.protocol === "jumpserver") {
      if (connectNow) openGateway(once ? {...saved, password:once} : saved, { fresh: !!once || saved.id === gateway?.config.id });
      return;
    }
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

  const updateSidebarSession = async (session: SessionConfig, target?: SessionDrop) => {
    const updated = target
      ? await api.moveSession(session.id, target)
      : await api.upsertSession(session);
    const updatedSession = updated.find((s) => s.id === session.id) ?? session;
    setSessions(updated);
    markBackupDirty();
    setTabs((prev) =>
      prev.map((t) => (t.session.id === updatedSession.id ? { ...t, session: updatedSession } : t)),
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
    if (session.id === gateway?.config.id && jumpSessions.length) {
      await message("请先关闭该堡垒机的资产标签。");
      return;
    }
    const confirmed = await ask(`确定删除会话「${session.name}」吗？`, {
      title: "确认删除",
      kind: "warning",
      okLabel: "删除",
      cancelLabel: "取消",
    });
    if (!confirmed) return;
    const updated = await api.deleteSession(session.id);
    if (session.id === gateway?.config.id) closeJump();
    setSessions(updated);
    markBackupDirty();
  };

  return (
    <div className="app-frame">
      <header className="top-toolbar" data-tauri-drag-region>
        <div className="toolbar-group toolbar-brand" data-tauri-drag-region>
          <TerminalIcon size={14} className="toolbar-brand-icon" />
          <span className="toolbar-brand-name" data-tauri-drag-region>ShellX — SSH &amp; SFTP</span>
          {availableUpdate && (
            <button
              className="update-badge-btn"
              onClick={() => openSettingsTab("update")}
              title="点击查看新版本详情"
            >
              发现新版本 v{availableUpdate.latestVersion}
            </button>
          )}
        </div>

        <div className="titlebar-drag-spacer" data-tauri-drag-region />

        <div className="toolbar-right">
          {protectedMode && !locked && <button className="window-ctrl-btn" title="锁定工作区 (Ctrl+Shift+L)" aria-label="锁定工作区" onClick={() => void api.lockWorkspace()}><Lock size={14} /></button>}
          <LayoutControls
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            splitView={splitView && activeTab?.session.protocol !== "ftp"}
            splitDisabled={!activeTab || activeTab.session.protocol === "ftp"}
            onToggleSplitView={toggleSplitView}
            bottomPanelOpen={bottomPanelOpen}
            onToggleBottomPanel={() => setBottomPanelOpen((v) => !v)}
          />
          <div className="window-controls">
            <button
              type="button"
              className="window-ctrl-btn"
              onClick={() => void getCurrentWindow().minimize()}
              title="最小化"
              aria-label="最小化"
            >
              <svg viewBox="0 0 10 10" width="10" height="10" fill="currentColor" aria-hidden="true">
                <rect x="0" y="5" width="10" height="1" />
              </svg>
            </button>
            <button
              type="button"
              className="window-ctrl-btn"
              onClick={() => void getCurrentWindow().toggleMaximize()}
              title={windowMaximized ? "还原" : "最大化"}
              aria-label={windowMaximized ? "还原" : "最大化"}
            >
              {windowMaximized ? (
                <svg viewBox="0 0 10 10" width="10" height="10" fill="currentColor" aria-hidden="true">
                  <path d="M2 0h8v8H8v2H0V2h2V0zm1 1v1h5v5h1V1H3zM1 3v6h6V3H1z" />
                </svg>
              ) : (
                <svg viewBox="0 0 10 10" width="10" height="10" fill="currentColor" aria-hidden="true">
                  <path d="M0 0h10v10H0V0zm1 1v8h8V1H1z" />
                </svg>
              )}
            </button>
            <button
              type="button"
              className="window-ctrl-btn window-ctrl-close"
              onClick={() => void getCurrentWindow().close()}
              title="关闭"
              aria-label="关闭"
            >
              <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
                <path d="M1 1l8 8M9 1l-8 8" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <div className="app-shell" inert={locked !== false} style={locked !== false ? { visibility: "hidden" } : undefined}>
        <nav className="activity-bar" aria-label="主活动栏">
          <div className="activity-bar-top">
            <button
              type="button"
              className={`activity-btn ${sidebarOpen ? "active" : ""}`}
              onClick={() => setSidebarOpen(v => !v)}
              title={sidebarOpen ? "隐藏会话列表 (Alt+B)" : "显示会话列表 (Alt+B)"}
              aria-pressed={sidebarOpen}
            >
              <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
                <rect x="2" y="3" width="18" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.7" />
                <path d="M8 3v16" stroke="currentColor" strokeWidth="1.7" />
                {sidebarOpen && <path d="M8 3H4.5A2.5 2.5 0 0 0 2 5.5v11A2.5 2.5 0 0 0 4.5 19H8Z" fill="currentColor" opacity=".38" />}
              </svg>
            </button>
            <button
              type="button"
              className={`activity-btn ${isManagerActive ? "active" : ""}`}
              onClick={openManagerTab}
              title="会话管理 (Alt+O)"
              aria-pressed={isManagerActive}
            >
              <MonitorCog size={22} strokeWidth={1.7} absoluteStrokeWidth />
            </button>
            <button
              type="button"
              className="activity-btn"
              onClick={() => openNewSessionModal()}
              title="新建连接"
              aria-label="新建连接"
            >
              <SquarePlus size={22} strokeWidth={1.7} absoluteStrokeWidth />
            </button>
          </div>

          <div className="activity-bar-bottom">
            {locked === false && backupChanges !== undefined && (
              <GitHubAccountWidget
                customGroups={customGroups}
                backupChanges={backupChanges}
                onBackedUp={clearBackupDirty}
                onRestored={handleGitHubRestored}
              />
            )}
            <button
              type="button"
              className={`activity-btn ${isSettingsActive ? "active" : ""}`}
              onClick={() => openSettingsTab()}
              title="系统设置"
              aria-pressed={isSettingsActive}
            >
              <Settings size={20} strokeWidth={1.7} absoluteStrokeWidth />
              {availableUpdate && <span className="activity-badge-dot" />}
            </button>
          </div>
        </nav>

        <div style={{display: sidebarOpen ? "contents" : "none"}}>
            <SessionSidebar
              favorites={favorites}
              favoriteAssetNames={favoriteAssetNames}
              saveFavoriteNames={saveFavoriteNames}
              onToggleFavorite={key => saveFavorites(toggleFavorite(favorites, key))}
              onReorderFavorites={saveFavorites}
              collapsedGroups={collapsedGroups}
              onCollapsedChange={saveCollapsedGroups}
              onAddGateway={addGateway}
              jump={gateway ? {
                setDirectPrompt,
                beginSSH: (key, name) => {
                  const existing = tabs.find(tab => tab.jumpAssetKey === key);
                  if (existing) {
                    setActiveTabId(existing.tabId);
                    return;
                  }
                  const preparing = new AbortController();
                  const tab = createSessionTab({ ...gateway.config, id:"", name, protocol:"ssh", defaultMode:"shell" });
                  preparing.signal.addEventListener("abort", () => {
                    setTabs(prev => prev.filter(t => t.preparing !== preparing));
                    const latest = workspace.current;
                    const remaining = latest.items.filter(item => item.id !== tab.tabId);
                    const fallback = remaining.find(item => item.id === activeTabId)?.id
                      ?? (latest.gateway ? JUMP_ID : remaining.at(-1)?.id ?? null);
                    setActiveTabId(current => current === tab.tabId ? fallback : current);
                  }, { once: true });
                  setTabs(prev => [...prev, { ...tab, jumpAssetKey:key, preparing }]);
                  setActiveTabId(tab.tabId);
                  return preparing;
                },
                openSSH: (session, preparing) => openSessionTab(session, true, preparing),
                gateway, active: jumpAsset?.id ?? null,
                authenticate: (keepTab) => {
                  setGateway(prev => prev?.profile === gateway.profile ? {...prev, deferred:false} : prev);
                  if (!keepTab) setActiveTabId(JUMP_ID);
                },
                open: session => {
                  setJumpSessions(prev => prev.some(s => s.id === session.id) ? prev : [...prev, session]);
                  setActiveTabId(JUMP_ID + session.id);
                }
              } : undefined}
              width={sidebarWidth}
              sessions={sessions}
              groups={existingGroups}
              onConnect={(s) => openSessionTab(s, false)}
              onConnectFavoriteGateway={(s, favoriteAssetKey) => openGateway(s, { favoriteAssetKey })}
              onSplitConnect={activeTab?.session.protocol === "ssh" && !activeTab.split
                ? async (session, stacked) => {
                    const resolved = await connections.resolveSession(session);
                    const latest = workspace.current;
                    const source = latest.tabs.find(t => t.tabId === activeTab.tabId);
                    if (resolved && source && !source.split && latest.activeTabId === source.tabId) {
                      splits.splitTerminal(source, stacked, resolved);
                    }
                  }
                : undefined}
              onConnectNewTab={(s) => openSessionTab(s, true)}
              onEdit={(s) => {
                setEditingSession(s);
                setNewSessionGroup(undefined);
                setModalOpen(true);
              }}
              onRename={(session, name) => updateSidebarSession({ ...session, name })}
              onMove={updateSidebarSession}
              onDuplicate={handleDuplicate}
              onDelete={handleDelete}
              onManageGroups={handleManageGroups}
              onAddSession={openNewSessionModal}
            />
            <div
              className={`sidebar-splitter ${resizingSidebar ? "active" : ""}`}
              onMouseDown={handleSidebarResizeStart}
              onDoubleClick={resetSidebarWidth}
              title="拖动调整左侧目录宽度，双击恢复默认宽度"
            />
        </div>

        <main className="workspace">
          <div className="workspace-main">
          <TabBar items={items} active={activeTabId} nativeMenu={isJumpActive} locked={locked !== false}
            recent={recent} select={setActiveTabId} close={closeTabs} reconnect={reconnectTab}
            manager={openManagerTab} duplicate={id => {
              const tab = tabs.find(t => t.tabId === id);
              if (tab) void openSessionTab({ ...tab.session, defaultMode: tab.mode }, true);
            }} />

          <SessionPanes tabs={tabs} activeTab={activeTab} hidden={isSpecialTabActive}
            measure={locked === false && !background} connections={connections} splits={splits} />

        {(gateway?.apiId || gateway?.deferred) && activeTabId === JUMP_ID && (
          <div style={{flex:1,display:"grid",placeItems:"center",color:"var(--text-secondary)"}}>
            从左侧目录选择资产
          </div>
        )}
        {gateway && <Suspense fallback={null}><JumpHome key={gateway.profile} gateway={gateway} hasAssets={!!jumpSessions.length}
          active={showGatewayLogin} hidden={jumpHidden}
          change={update=>setGateway(prev => prev?.profile === gateway.profile ? {...prev, ...update} : prev)} /></Suspense>}
        {gateway && jumpSessions.map(s => <Suspense fallback={null} key={s.id}><JumpServerPane gateway={gateway} session={s} active={s === jumpAsset} hidden={jumpHidden} onStatusChange={updateJumpStatus} /></Suspense>)}
        {managerTabOpen && <Suspense fallback={null}><SessionManagerPane
          onImport={async (items) => {
            setSessions(await api.importSessions(items));
            markBackupDirty();
          }}
          visible={isManagerActive}
          groups={existingGroups}
          onManageGroups={handleManageGroups}
          sessions={sessions}
          showOnStartup={showOnStartup}
          onToggleShowOnStartup={handleToggleShowOnStartup}
          onConnect={(s) => openSessionTab(s, false)}
          onAdd={openNewSessionModal}
          onEdit={(s) => {
            setEditingSession(s);
            setNewSessionGroup(undefined);
            setModalOpen(true);
          }}
          onDuplicate={handleDuplicate}
          onDelete={handleDelete}
        /></Suspense>}

        {settingsTabOpen && locked === false && <Suspense fallback={null}><SettingsPane
          sessions={sessions}
          visible={isSettingsActive}
          activeCategory={settingsCategory}
          onCategoryChange={setSettingsCategory}
          updateResult={updateResult}
          onUpdateChecked={setUpdateResult}
          showOnStartup={showOnStartup}
          onToggleShowOnStartup={handleToggleShowOnStartup}
        /></Suspense>}

        {!activeTab && !isSpecialTabActive && !preparingActive && (
          <div className="empty-state">
            <h2>ShellX · SSH &amp; SFTP 工作台</h2>
            <p>
              在左侧单击选中会话或资产，双击或按 Enter 连接。连接后在顶部标签内一键切换 <strong>Shell 终端</strong> 与{" "}
              <strong>SFTP 双栏文件传输</strong>（快捷键 <code>Alt+1</code> / <code>Alt+2</code>）。
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn" onClick={openManagerTab}>
                <MonitorCog size={14} />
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

      {groupAction && (
        <GroupManager
          initial={groupAction}
          groups={existingGroups}
          sessions={sessions}
          onChange={handleGroupChange}
          onClose={() => setGroupAction(null)}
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
          onTest={config => {
            if (jumpSessions.length) { void message("请先关闭资产标签再测试连接"); return; }
            setModalOpen(false);
            openGateway(config, { fresh: true, test: true });
          }}
          onSave={handleSaveSession}
        />
      )}

      {locked && (
        <div className="modal-backdrop" style={{ zIndex: 100000, top: 35, background: "var(--bg-panel)" }}>
          <div className="modal" style={{ width: 380 }}>
            <div className="modal-header">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Lock size={15} />
                {recovering ? "通过本机恢复密钥重设主控密码" : "输入主控密码解锁"}
              </span>
            </div>
            <div className="modal-body">
              <div className="form-field">
                {recovering && <><label>恢复密钥</label>
                  <input type="password" autoComplete="off" value={recovery} onChange={e => setRecovery(e.target.value)} />
                  <p>重设后原恢复密钥失效，请重新生成并更新云备份。</p></>}
                <label>{recovering ? "新主控密码（至少 8 个字符）" : "主控密码"}</label>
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
              <button className="btn" disabled={unlockBusy} onClick={() => { setRecovering(!recovering); setUnlockPw(""); setRecovery(""); setUnlockError(null); }}>
                {recovering ? "返回" : "使用恢复密钥"}
              </button>
              <button className="btn btn-primary" disabled={unlockBusy} onClick={handleUnlock}>
                {unlockBusy ? "正在验证…" : recovering ? "重设并解锁" : "解锁"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
