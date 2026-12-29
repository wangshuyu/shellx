import { JumpHome } from "./components/JumpHome";
import type { Gateway, JumpSession } from "./components/JumpDirectory";
import { JumpServerPane } from "./components/JumpServerPane";
import { compareGroups, DEFAULT_GROUP, toggleFavorite, type SessionDrop } from "./sessionFolders";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Menu } from "@tauri-apps/api/menu";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  ArrowRightToLine,
  ListX,
  Globe,
  Columns2,
  Copy,
  FolderOpen,
  MonitorCog,
  Lock,
  Plus,
  RotateCw,
  Settings,
  SquarePlus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { api } from "./api";
import { BottomLogPanel } from "./components/BottomLogPanel";
import { GitHubAccountWidget } from "./components/GitHubAccountWidget";
import { LayoutControls } from "./components/LayoutControls";
import { confirmDeleteGroup, GroupManager, type GroupAction, type GroupManagerAction } from "./components/GroupManager";
import { promptForm } from "./components/Prompt";
import { SessionManagerPane } from "./components/SessionManagerPane";
import { SessionModal } from "./components/SessionModal";
import { SessionSidebar } from "./components/SessionSidebar";
import { SettingsPane, type SettingsTab } from "./components/SettingsPane";
import { SftpPane } from "./components/SftpPane";
import { TerminalPane } from "./components/TerminalPane";
import type { AppSettings, GitHubRestoreResult, ConnStatus, OpenTab, SessionConfig, TabMode, UpdateCheckResult } from "./types";

const DEFAULT_SIDEBAR_WIDTH = 256;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 520;
const DEFAULT_SPLIT_RATIO = 50;
const DEFAULT_BOTTOM_PANEL_HEIGHT = 200;
const MIN_BOTTOM_PANEL_HEIGHT = 110;
const SETTINGS_TAB_ID = "__shellx_settings__";
const JUMP_ID = "__jumpserver__";
const MANAGER_TAB_ID = "__shellx_manager__";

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

function createTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function createSessionTab(session: SessionConfig): OpenTab {
  const mode = session.protocol === "ftp" ? "sftp" : session.defaultMode || "shell";
  return {
    tabId: createTabId(),
    session,
    mode,
    status: "connecting",
    sftpActivated: mode === "sftp",
    connectSeq: 1,
  };
}

export default function App() {
  const [sessions, setSessions] = useState<SessionConfig[]>([]);
  const [groupAction, setGroupAction] = useState<GroupManagerAction | null>(null);
  const [windowMaximized, setWindowMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    const sync = () => {
      win.isMaximized().then(setWindowMaximized).catch(() => {});
    };
    sync();
    win.onResized(sync).then((fn) => { unlisten = fn; }).catch(() => {});
    return () => { unlisten?.(); };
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
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!tabMenu) return;
    const dismiss = () => setTabMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("blur", dismiss);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("keydown", onKey);
    };
  }, [tabMenu]);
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

  const closeManagerTab = useCallback(() => {
    setManagerTabOpen(false);
    setActiveTabId((prev) =>
      prev === MANAGER_TAB_ID
        ? (tabs[tabs.length - 1]?.tabId ?? (settingsTabOpen ? SETTINGS_TAB_ID : null))
        : prev,
    );
  }, [tabs, settingsTabOpen]);

  const openSettingsTab = useCallback((category?: SettingsTab) => {
    if (category) setSettingsCategory(category);
    setSettingsTabOpen(true);
    setActiveTabId(SETTINGS_TAB_ID);
  }, []);

  const closeSettingsTab = useCallback(() => {
    setSettingsTabOpen(false);
    setActiveTabId((prev) =>
      prev === SETTINGS_TAB_ID
        ? (tabs[tabs.length - 1]?.tabId ?? (managerTabOpen ? MANAGER_TAB_ID : null))
        : prev,
    );
  }, [tabs, managerTabOpen]);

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
          setLocked(false);
          api.listSessions().then(setSessions).catch(console.error);
        }
      })
      .catch(() => {
        setLocked(false);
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

    let unlistenSettings: (() => void) | undefined;
    listen("app:open-settings", () => {
      setSettingsCategory("general");
      setSettingsTabOpen(true);
      setActiveTabId(SETTINGS_TAB_ID);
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

  const isSettingsActive = settingsTabOpen && activeTabId === SETTINGS_TAB_ID;
  const isManagerActive = managerTabOpen && activeTabId === MANAGER_TAB_ID;
  const jumpAsset = jumpSessions.find(s => JUMP_ID + s.id === activeTabId);
  const preparingActive = tabs.some(t => t.tabId === activeTabId && t.preparing);
  const showGatewayLogin = activeTabId === JUMP_ID || (preparingActive && !gateway?.apiId && !gateway?.web);
  const isJumpActive = jumpOpen && (showGatewayLogin || !!jumpAsset);
  const [directPrompt, setDirectPrompt] = useState(false);
  const jumpHidden = directPrompt || modalOpen || resizingSidebar || locked !== false;
  const showJumpDirectory = useCallback(() => {
    setSidebarOpen(true);
    setActiveTabId(current => {
      if (!gateway?.apiId || !jumpSessions.length) return JUMP_ID;
      return jumpSessions.some(s => JUMP_ID + s.id === current) ? current : JUMP_ID + jumpSessions[jumpSessions.length - 1].id;
    });
  }, [gateway?.apiId, jumpSessions]);

  const closeAsset = (id: string) => {
    setJumpSessions(prev => prev.filter(s => s.id !== id));
    if (jumpAsset?.id === id) {
      const index = jumpSessions.indexOf(jumpAsset);
      const next = jumpSessions[index + 1] ?? jumpSessions[index - 1];
      setActiveTabId(next ? JUMP_ID + next.id : JUMP_ID);
      if (!next) setSidebarOpen(true);
    }
  };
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
      showJumpDirectory();
      return;
    }
    if (jumpSessions.length) {
      void message("请先关闭已连接的资产标签，再切换或重新登录堡垒机。");
      return;
    }
    let origin: string;
    try { origin = new URL("https://" + config.host + ":" + config.port).origin; }
    catch { void message("堡垒机地址无效，请编辑会话"); return; }
    setGateway({config, origin, profile: fresh || !config.id ? crypto.randomUUID() : config.id,
      deferred: !favoriteAssetKey && !fresh && !test && !!config.id && !!config.jump?.autoLogin && !!config.password,
      test, favoriteAssetKey, temporary: test || fresh || !config.id});
    setSidebarOpen(true);
    setActiveTabId(JUMP_ID);
  }, [gateway, jumpSessions.length, showJumpDirectory]);

  const openSessionTab = useCallback(async (session: SessionConfig, forceNew = false, preparing?: AbortController) => {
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
    const newTab = createSessionTab(resolved);
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.tabId);
  }, [tabs, markBackupDirty, openGateway]);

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

  const splitTerminal = (source: OpenTab, verticallyStacked: boolean) => {
    setTabMenu(null);
    setSplitView(false);
    setActiveTabId(source.tabId);
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId !== source.tabId
          ? t
          : {
              ...t,
              mode: "shell",
              split: t.split
                ? { ...t.split, stacked: verticallyStacked }
                : {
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
    const promoted = target.split;
    api.sshDisconnect(tabId).catch(() => {});
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? {
              ...t,
              tabId: promoted.paneId,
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
  }, []);

  const updateSplitStatus = useCallback((tabId: string, status: ConnStatus, error?: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId && t.split
          ? { ...t, split: { ...t.split, status, error } }
          : t,
      ),
    );
  }, []);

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

  const releaseTab = (target: OpenTab) => {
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

  const closeTab = (tabId: string) => {
    const target = tabs.find(t => t.tabId === tabId);
    if (!target) return;
    releaseTab(target);
    if (target.preparing) return;
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.tabId === tabId);
      const next = prev.filter((t) => t.tabId !== tabId);
      if (activeTabId === tabId) {
        const fallback =
          next[Math.min(idx, next.length - 1)]?.tabId ??
          (managerTabOpen ? MANAGER_TAB_ID : settingsTabOpen ? SETTINGS_TAB_ID : null);
        setActiveTabId(fallback);
      }
      return next;
    });
  };

  const showGatewayTab = jumpOpen && !gateway?.apiId && !gateway?.deferred;
  const tabOrder = [
    ...tabs.map(t => t.tabId),
    ...(showGatewayTab ? [JUMP_ID] : []),
    ...jumpSessions.map(s => JUMP_ID + s.id),
    ...(managerTabOpen ? [MANAGER_TAB_ID] : []),
    ...(settingsTabOpen ? [SETTINGS_TAB_ID] : []),
  ];
  const openTabMenu = (tabId: string) => async (event: ReactMouseEvent) => {
    event.preventDefault();
    const { clientX: x, clientY: y } = event;
    // A native child WebView covers HTML overlays. Keep it visible under a native menu.
    if (isJumpActive) {
      try {
        const items = tabMenuItems(tabId).map(({ text, enabled, action }) => ({ text, enabled, action }));
        const menu = await Menu.new({ items });
        try {
          await menu.popup(new LogicalPosition(x, y));
        } finally {
          await menu.close();
        }
      } catch (error) {
        await message(String(error), { title: "无法打开标签菜单", kind: "error" });
      }
      return;
    }
    setTabMenu({ tabId, x: Math.min(x, window.innerWidth - 180),
      y: Math.min(y, window.innerHeight - 200) });
  };
  const closeSelectedTabs = (keepId: string, ids: string[]) => {
    const closing = new Set(ids);
    const remainingAssets = jumpSessions.filter(s => !closing.has(JUMP_ID + s.id));
    const remainingTabs = tabs.filter(t => !closing.has(t.tabId));
    for (const tab of tabs) if (closing.has(tab.tabId)) releaseTab(tab);
    setTabs(prev => prev.filter(t => !closing.has(t.tabId)));
    setJumpSessions(prev => prev.filter(s => !closing.has(JUMP_ID + s.id)));
    if (closing.has(MANAGER_TAB_ID)) setManagerTabOpen(false);
    if (closing.has(SETTINGS_TAB_ID)) setSettingsTabOpen(false);
    // A retained web session still needs its gateway.
    if (closing.has(JUMP_ID) && !remainingAssets.length && !remainingTabs.some(t => t.preparing)) {
      setGateway(null);
    }
    setActiveTabId(keepId);
  };

  const tabMenuItems = (id: string) => {
    const tab = tabs.find(t => t.tabId === id);
    const right = tabOrder.slice(tabOrder.indexOf(id) + 1);
    const others = tabOrder.filter(other => other !== id);
    const items = [
      { text: "关闭", icon: X, enabled: id !== JUMP_ID || !jumpSessions.length, action: () => {
        if (tab) closeTab(id);
        else if (id === SETTINGS_TAB_ID) closeSettingsTab();
        else if (id === MANAGER_TAB_ID) closeManagerTab();
        else if (id === JUMP_ID) closeJump();
        else closeAsset(id.slice(JUMP_ID.length));
      } },
      { text: "关闭右侧全部", icon: ArrowRightToLine, enabled: !!right.length,
        action: () => closeSelectedTabs(id, right) },
      { text: "关闭其它标签", icon: ListX, enabled: !!others.length,
        action: () => closeSelectedTabs(id, others) },
    ];
    if (tab && !tab.preparing) {
      items.push(
        { text: "重连", icon: RotateCw, enabled: true, action: () => reconnectTab(id) },
        { text: "复制标签", icon: Copy, enabled: true,
          action: () => { void openSessionTab({ ...tab.session, defaultMode: tab.mode }, true); } },
      );
    }
    return items;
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

      <div className="app-shell">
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
                    setActiveTabId(current => current === tab.tabId ? activeTabId : current);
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
          <div className="tab-bar">
            {tabs.map((tab) => (
              <div
                key={tab.tabId}
                ref={tab.jumpAssetKey && tab.tabId === activeTabId ? el => {
                  el?.scrollIntoView({block:"nearest", inline:"nearest"});
                } : undefined}
                className={`host-tab ${tab.tabId === activeTabId ? "active" : ""}`}
                onClick={() => setActiveTabId(tab.tabId)}
                onContextMenu={openTabMenu(tab.tabId)}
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
                {tab.jumpAssetKey && tab.status === "connecting" && (
                  <small role="status" style={{flexShrink:0,color:"var(--warning)"}}>
                    {tab.preparing ? "加载中…" : "连接中…"}
                  </small>
                )}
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

            {showGatewayTab && (
              <div className={`host-tab ${activeTabId === JUMP_ID ? "active" : ""}`}
                onContextMenu={openTabMenu(JUMP_ID)}
                onClick={() => setActiveTabId(JUMP_ID)}
                onAuxClick={e => { if (e.button === 1 && !jumpSessions.length) closeJump(); }}>
                <Globe size={13} className="host-tab-icon" />
                <span className="host-tab-title">{gateway?.config.name || "JumpServer"}</span>
                <button className="icon-btn" disabled={!!jumpSessions.length} title={jumpSessions.length ? "请先关闭资产标签" : "关闭 JumpServer"}
                  onClick={e => { e.stopPropagation(); closeJump(); }}>
                  <X size={12} />
                </button>
              </div>
            )}
            {jumpSessions.map(s => (
              <div key={s.id} className={`host-tab ${jumpAsset === s ? "active" : ""}`}
                onContextMenu={openTabMenu(JUMP_ID + s.id)}
                onClick={() => setActiveTabId(JUMP_ID + s.id)}
                onAuxClick={e => { if (e.button === 1) closeAsset(s.id); }}>
                <span className={`status-dot ${jumpStatuses.get(s) ?? "connecting"}`} />
                <Globe size={13} /><span className="host-tab-title" title={s.protocol.toUpperCase() + " · " + s.address}>{s.name || s.address}</span>
                <button className="icon-btn" title="关闭资产" onClick={e => {e.stopPropagation(); closeAsset(s.id);}}><X size={12}/></button>
              </div>
            ))}
            {managerTabOpen && (
              <div
                key={MANAGER_TAB_ID}
                className={`host-tab ${isManagerActive ? "active" : ""}`}
                onContextMenu={openTabMenu(MANAGER_TAB_ID)}
                onClick={() => setActiveTabId(MANAGER_TAB_ID)}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeManagerTab();
                  }
                }}
              >
                <MonitorCog size={13} className="host-tab-icon" />
                <span className="host-tab-title">会话管理</span>
                <button
                  className="icon-btn"
                  style={{ width: 18, height: 18 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeManagerTab();
                  }}
                  title="关闭会话管理标签"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {settingsTabOpen && (
              <div
                key={SETTINGS_TAB_ID}
                className={`host-tab ${isSettingsActive ? "active" : ""}`}
                onContextMenu={openTabMenu(SETTINGS_TAB_ID)}
                onClick={() => setActiveTabId(SETTINGS_TAB_ID)}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeSettingsTab();
                  }
                }}
              >
                <Settings size={13} className="host-tab-icon" />
                <span className="host-tab-title">系统设置</span>
                <button
                  className="icon-btn"
                  style={{ width: 18, height: 18 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeSettingsTab();
                  }}
                  title="关闭设置标签"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            <button
              className="icon-btn"
              onClick={openManagerTab}
              title="打开会话管理 (Alt+O)"
            >
              <Plus size={15} />
            </button>
          </div>

          {tabMenu && tabOrder.includes(tabMenu.tabId) && (
            <div
              className="ctx-menu"
              style={{ left: tabMenu.x, top: tabMenu.y }}
              onPointerDown={(event) => event.stopPropagation()}
              onContextMenu={(event) => event.preventDefault()}
            >
              {tabMenuItems(tabMenu.tabId).map(({ text, icon: Icon, enabled, action }) => (
                <button key={text} className="ctx-item" disabled={!enabled} onClick={() => {
                  setTabMenu(null);
                  action();
                }}>
                  <Icon size={13} />{text}
                </button>
              ))}
            </div>
          )}

        {activeTab && (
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
            </div>
          </div>
        )}

        {tabs.length > 0 && (
          <div
            className="tab-body"
            ref={tabBodyRef}
            style={{ display: isSpecialTabActive ? "none" : undefined }}
          >
            {tabs.map((tab) => {
              if (tab.preparing) return null;
              const isActive = !isSpecialTabActive && tab.tabId === activeTabId;
              const isSplit = isActive && splitView && tab.session.protocol !== "ftp";
              const showTerminal = isActive && (isSplit || tab.mode === "shell");
              const showShellSplit = isActive && !isSplit && tab.mode === "shell" && !!tab.split;
              const showSftp = isActive && (isSplit || tab.mode === "sftp");
              return (
                <div
                  key={tab.slotKey ?? tab.tabId}
                  className={`pane-slot ${isActive ? "" : "hidden"} ${isSplit ? "split-mode" : ""}`}
                >
                  {tab.session.protocol !== "ftp" && (
                    <div
                      key="terminal"
                      className={`pane-host ${showShellSplit ? (tab.split!.stacked ? "shell-split-v" : "shell-split-h") : ""}`}
                      style={
                        isSplit
                          ? { flex: `0 0 ${splitRatio}%` }
                          : { display: showTerminal ? "flex" : "none" }
                      }
                    >
                      <div
                        key={tab.tabId}
                        className="pane-host"
                        style={showShellSplit ? { flex: `0 0 ${tab.split!.ratio}%` } : undefined}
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
                          splitStacked={showShellSplit ? tab.split!.stacked : undefined}
                          onSplit={(stacked) => splitTerminal(tab, stacked)}
                          onUnsplit={showShellSplit ? () => unsplitTerminal(tab.tabId) : undefined}
                          onClose={showShellSplit ? () => closeSplitPane(tab.tabId, "primary") : undefined}
                        />
                      </div>
                      {tab.split && (
                        <>
                          {showShellSplit && (
                            <div
                              key="shell-divider"
                              className={`sx-divider ${tab.split.stacked ? "vertical" : "horizontal"}`}
                              onDoubleClick={() => updateSplitRatio(tab.tabId, 50)}
                              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
                              onPointerMove={(e) => {
                                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                                const host = e.currentTarget.parentElement;
                                if (!host) return;
                                const r = host.getBoundingClientRect();
                                const ratio = tab.split!.stacked
                                  ? (e.clientY - r.top) / r.height
                                  : (e.clientX - r.left) / r.width;
                                updateSplitRatio(tab.tabId, Math.max(20, Math.min(80, ratio * 100)));
                              }}
                            />
                          )}
                          <div
                            key={tab.split.paneId}
                            className="pane-host"
                            style={showShellSplit ? { flex: "1 1 0%" } : { display: "none" }}
                          >
                            <TerminalPane
                              tabId={tab.split.paneId}
                              session={tab.session}
                              visible={showShellSplit}
                              status={tab.split.status}
                              error={tab.split.error}
                              connectSeq={tab.split.connectSeq}
                              onStatusChange={(s, err) => updateSplitStatus(tab.tabId, s, err)}
                              onReconnect={() => reconnectSplitPane(tab.tabId)}
                              splitStacked={showShellSplit ? tab.split.stacked : undefined}
                              onSplit={(stacked) => splitTerminal(tab, stacked)}
                              onUnsplit={showShellSplit ? () => unsplitTerminal(tab.tabId) : undefined}
                              onClose={showShellSplit ? () => closeSplitPane(tab.tabId, "secondary") : undefined}
                            />
                          </div>
                        </>
                      )}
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
        )}

        {(gateway?.apiId || gateway?.deferred) && activeTabId === JUMP_ID && (
          <div style={{flex:1,display:"grid",placeItems:"center",color:"var(--text-secondary)"}}>
            从左侧目录选择资产
          </div>
        )}
        {gateway && <JumpHome key={gateway.profile} gateway={gateway} hasAssets={!!jumpSessions.length}
          active={showGatewayLogin} hidden={jumpHidden}
          change={update=>setGateway(prev => prev?.profile === gateway.profile ? {...prev, ...update} : prev)} />}
        {gateway && jumpSessions.map(s => <JumpServerPane gateway={gateway} key={s.id} session={s} active={s === jumpAsset} hidden={jumpHidden} onStatusChange={updateJumpStatus} />)}
        <SessionManagerPane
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
        />

        <SettingsPane
          sessions={sessions}
          visible={isSettingsActive}
          activeCategory={settingsCategory}
          onCategoryChange={setSettingsCategory}
          updateResult={updateResult}
          onUpdateChecked={setUpdateResult}
          showOnStartup={showOnStartup}
          onToggleShowOnStartup={handleToggleShowOnStartup}
        />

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
