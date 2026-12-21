import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Download,
  Eye,
  EyeOff,
  File,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { alignFileRows, sortEntries, type SortKey, type SortDir, type SortState } from "../fileRows";
import { api } from "../api";
import { FileDiffDialog, type DiffSource } from "./FileDiffDialog";
import { compareDirectories, ComparisonCache, type Comparison, type Difference } from "../compareDirectories";
import type { AppSettings, ConnStatus, DirListing, FileEntry, SessionConfig, TransferProgress } from "../types";

interface Props {
  tabId: string;
  session: SessionConfig;
  visible: boolean;
  activated: boolean;
  status: ConnStatus;
  error?: string;
  connectSeq: number;
  onStatusChange: (status: ConnStatus, error?: string) => void;
}

const differenceLabels: Record<Difference, string> = {
  left: "仅左侧",
  right: "仅右侧",
  type: "类型不同",
  size: "大小不同",
  content: "内容不同",
  nested: "子目录有差异",
  pending: "扫描中",
  incomplete: "未完整对比",
};

interface SyncParent {
  left: string;
  right: string;
  child: [FileEntry, FileEntry];
}

interface ContextMenuState {
  side: "local" | "remote";
  x: number;
  y: number;
  entry: FileEntry | null;
}

interface PromptState {
  title: string;
  value: string;
  onConfirm: (val: string) => Promise<void>;
}

interface TransferGroup {
  id: string;
  name: string;
  isDir: boolean;
  direction: "upload" | "download";
  done: boolean;
  error?: string;
  children: TransferProgress[];
}

function formatSize(bytes: number, isDir: boolean): string {
  if (isDir) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(unixSec: number): string {
  if (!unixSec) return "";
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parentLocalPath(p: string): string {
  const normalized = p.replace(/[\\/]+$/, "");
  const idx = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (idx <= 0) return p;
  if (idx === 2 && normalized[1] === ":") return normalized.slice(0, 3);
  return normalized.slice(0, idx);
}

function parentRemotePath(p: string): string {
  if (p === "/" || !p) return "/";
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

function joinLocal(base: string, name: string): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`;
}

function joinRemote(base: string, name: string): string {
  return base === "/" ? `/${name}` : `${base.replace(/\/+$/, "")}/${name}`;
}

function isHiddenEntry(name: string): boolean {
  return name.startsWith(".") && name !== "." && name !== "..";
}

function matchesExcludePattern(name: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const target = name.toLowerCase();
  return patterns.some((pat) => {
    const escaped = pat.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(target);
  });
}

function normalizeLocalKey(path: string): string {
  return path.replace(/[\\/]+$/, "").toLowerCase();
}

function normalizeHiddenMap(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw) return {};
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") map[normalizeLocalKey(k)] = v;
  }
  return map;
}

function persistSettingsPatch(patch: Partial<AppSettings>): void {
  api
    .patchAppSettings(patch)
    .then((saved) => {
      window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
    })
    .catch(console.error);
}

function getBaseName(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function toggleSort(prev: SortState, key: SortKey): SortState {
  if (prev.key === key) {
    return { key, dir: prev.dir === "asc" ? "desc" : "asc" };
  }
  return { key, dir: key === "name" ? "asc" : "desc" };
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return null;
  return dir === "asc" ? <ChevronUp size={13} /> : <ChevronDown size={13} />;
}

export function SftpPane({
  tabId,
  session,
  visible,
  activated,
  status,
  error,
  connectSeq,
  onStatusChange,
}: Props) {
  const isFtp = session.protocol === "ftp";
  const [leftKind, setLeftKind] = useState<"local" | "remote">("local");
  const [rightKind, setRightKind] = useState<"local" | "remote">("remote");
  const leftKindRef = useRef<"local" | "remote">("local");
  const rightKindRef = useRef<"local" | "remote">("remote");

  const [localPath, setLocalPath] = useState("");
  const [localInput, setLocalInput] = useState("");
  const [localEntries, setLocalEntries] = useState<FileEntry[]>([]);
  const [localSelected, setLocalSelected] = useState<Set<string>>(() => new Set());
  const [localSort, setLocalSort] = useState<SortState>({ key: "name", dir: "asc" });
  const [localError, setLocalError] = useState<string | null>(null);
  const [loadingLocal, setLoadingLocal] = useState(false);

  const [remotePath, setRemotePath] = useState("");
  const [remoteInput, setRemoteInput] = useState("");
  const [remoteEntries, setRemoteEntries] = useState<FileEntry[]>([]);
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(() => new Set());
  const [remoteSort, setRemoteSort] = useState<SortState>({ key: "name", dir: "asc" });
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [loadingRemote, setLoadingRemote] = useState(false);

  const panesRef = useRef<HTMLDivElement | null>(null);
  const localWrapRef = useRef<HTMLDivElement | null>(null);
  const remoteWrapRef = useRef<HTMLDivElement | null>(null);
  const localAnchorRef = useRef<string | null>(null);
  const remoteAnchorRef = useRef<string | null>(null);
  const justDraggedRef = useRef(false);
  const [splitRatio, setSplitRatio] = useState<number>(50);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [transferHeight, setTransferHeight] = useState<number>(190);
  const [resizingTransfer, setResizingTransfer] = useState(false);
  const [marquee, setMarquee] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const [transferGroups, setTransferGroups] = useState<TransferGroup[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [transferMinimized, setTransferMinimized] = useState(true);
  const activeGroupIdRef = useRef<string | null>(null);
  const activeTargetSideRef = useRef<"local" | "remote">("remote");
  const refreshedGroupsRef = useRef<Set<string>>(new Set());
  const localPathRef = useRef("");
  const remotePathRef = useRef("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [promptModal, setPromptModal] = useState<PromptState | null>(null);
  const [deletingState, setDeletingState] = useState<{
    side: "local" | "remote";
    label: string;
  } | null>(null);
  const deleteCancelRef = useRef(false);
  // Each successful descent records both paths, even when their roots have different names.
  const [syncParents, setSyncParents] = useState<SyncParent[] | null>(null);
  const syncBrowse = syncParents !== null;
  const [compare, setCompare] = useState(false);
  const [diffSources, setDiffSources] = useState<[DiffSource, DiffSource] | null>(null);
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const syncing = useRef(false);
  const syncRevision = useRef(0);
  const [showHidden, setShowHidden] = useState<boolean>(true);
  const [localHiddenMap, setLocalHiddenMap] = useState<Record<string, string>>({});
  const [showManualHidden, setShowManualHidden] = useState(false);
  const [hiddenManagerOpen, setHiddenManagerOpen] = useState(false);
  const [transferConcurrency, setTransferConcurrency] = useState<number>(3);
  const [excludeRulesText, setExcludeRulesText] = useState<string>("");
  const [globalExcludeRulesText, setGlobalExcludeRulesText] = useState<string>("");

  useEffect(() => {
    const applySettings = (cfg: AppSettings) => {
      setSplitRatio(cfg.sftpSplitRatio);
      setTransferHeight(cfg.transferPanelHeight);
      setShowHidden(cfg.showHidden);
      const hidden = normalizeHiddenMap(cfg.localHiddenPaths);
      setLocalHiddenMap((previous) =>
        Object.keys(previous).length === Object.keys(hidden).length &&
        Object.keys(hidden).every((path) => previous[path] === hidden[path]) ? previous : hidden
      );
      setTransferConcurrency(cfg.transferConcurrency);
      setExcludeRulesText(cfg.transferExcludeRules);
      setGlobalExcludeRulesText(cfg.globalExcludeRules);
    };

    api.getAppSettings().then(applySettings).catch(() => {});

    const onSettingsChanged = (e: Event) => {
      const detail = (e as CustomEvent<AppSettings>).detail;
      if (detail) applySettings(detail);
      else api.getAppSettings().then(applySettings).catch(() => {});
    };
    window.addEventListener("shellx:settings-changed", onSettingsChanged);
    return () => {
      window.removeEventListener("shellx:settings-changed", onSettingsChanged);
    };
  }, []);

  const excludePatterns = useMemo(
    () =>
      excludeRulesText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    [excludeRulesText],
  );

  const globalExcludePatterns = useMemo(
    () =>
      globalExcludeRulesText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    [globalExcludeRulesText],
  );

  const hiddenEntriesList = useMemo(
    () => Object.entries(localHiddenMap).sort((a, b) => a[1].localeCompare(b[1])),
    [localHiddenMap],
  );

  const toggleShowHidden = () => {
    setShowHidden((prev) => {
      const next = !prev;
      persistSettingsPatch({ showHidden: next });
      return next;
    });
  };

  const toggleLocalHiddenPath = (path: string) => {
    const key = normalizeLocalKey(path);
    setLocalHiddenMap((prev) => {
      const next = { ...prev };
      if (key in next) delete next[key];
      else next[key] = path;
      persistSettingsPatch({ localHiddenPaths: next });
      return next;
    });
  };

  const setLocalHiddenBatch = (paths: string[], hide: boolean) => {
    setLocalHiddenMap((prev) => {
      const next = { ...prev };
      for (const path of paths) {
        const key = normalizeLocalKey(path);
        if (hide) next[key] = path;
        else delete next[key];
      }
      persistSettingsPatch({ localHiddenPaths: next });
      return next;
    });
  };

  const clearLocalHiddenPaths = () => {
    setLocalHiddenMap({});
    persistSettingsPatch({ localHiddenPaths: {} });
  };

  const includeEntry = useCallback((entry: FileEntry, side: "left" | "right") => {
    if (!showHidden && isHiddenEntry(entry.name)) return false;
    if (showManualHidden) return true;
    const kind = side === "left" ? leftKind : rightKind;
    if (kind === "local" && normalizeLocalKey(entry.path) in localHiddenMap) return false;
    return !matchesExcludePattern(entry.name, globalExcludePatterns);
  }, [leftKind, rightKind, showHidden, showManualHidden, localHiddenMap, globalExcludePatterns]);

  const [comparison, setComparison] = useState<Comparison | null>(null);
  const differences = compare ? comparison?.differences : null;
  const [pairSort, setPairSort] = useState<{ side: "local" | "remote"; sort: SortState }>({
    side: "local", sort: localSort,
  });
  const changeSort = (side: "local" | "remote", key: SortKey) => {
    if (compare) {
      setPairSort(prev => ({ side, sort: toggleSort(prev.sort, key) }));
    } else {
      const setSort = side === "local" ? setLocalSort : setRemoteSort;
      setSort(prev => toggleSort(prev, key));
    }
  };
  const leftSort = compare ? pairSort.sort : localSort;
  const rightSort = compare ? pairSort.sort : remoteSort;

  const rows = useMemo(() => {
    const left = localEntries.filter(entry => includeEntry(entry, "left"));
    const right = remoteEntries.filter(entry => includeEntry(entry, "right"));
    if (!compare) {
      return { left: sortEntries(left, localSort), right: sortEntries(right, remoteSort) };
    }
    return { pairs: alignFileRows(left, right, pairSort.sort, pairSort.side) };
  }, [localEntries, remoteEntries, includeEntry, compare, localSort, remoteSort, pairSort]);

  const { leftRows, rightRows, sortedLocal, sortedRemote } = useMemo(() => {
    if (!rows.pairs) {
      return { leftRows: rows.left, rightRows: rows.right, sortedLocal: rows.left, sortedRemote: rows.right };
    }
    const pairs = onlyDifferences && differences
      ? rows.pairs.filter(pair => differences.has(pair.name)) : rows.pairs;
    const leftRows = pairs.map(pair => pair.left);
    const rightRows = pairs.map(pair => pair.right);
    // Selection and transfers must only see real files in display order.
    const exists = (entry: FileEntry | undefined): entry is FileEntry => !!entry;
    return { leftRows, rightRows, sortedLocal: leftRows.filter(exists), sortedRemote: rightRows.filter(exists) };
  }, [rows, differences, onlyDifferences]);

  useEffect(() => {
    const left = localWrapRef.current;
    const right = remoteWrapRef.current;
    if (!compare || !left || !right) return;
    const syncRight = () => { right.scrollTop = left.scrollTop; };
    const syncLeft = () => { left.scrollTop = right.scrollTop; };
    syncRight();
    left.addEventListener("scroll", syncRight);
    right.addEventListener("scroll", syncLeft);
    return () => {
      left.removeEventListener("scroll", syncRight);
      right.removeEventListener("scroll", syncLeft);
    };
  }, [compare]);

  // Close context menu on any outside click / Esc
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  // Auto-dismiss floating error toasts so they never linger or block the list
  useEffect(() => {
    if (!localError) return;
    const timer = window.setTimeout(() => setLocalError(null), 5000);
    return () => window.clearTimeout(timer);
  }, [localError]);

  useEffect(() => {
    if (!remoteError) return;
    const timer = window.setTimeout(() => setRemoteError(null), 5000);
    return () => window.clearTimeout(timer);
  }, [remoteError]);

  // Press Esc to dismiss deleting overlay & stop remaining queued deletions
  useEffect(() => {
    if (!deletingState) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        deleteCancelRef.current = true;
        setDeletingState(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deletingState]);

  const listDirectory = useCallback(
    (kind: "local" | "remote", target: string, background = false) => {
      if (kind === "local") return api.localList(target);
      return isFtp ? api.ftpList(tabId, target, background) : api.sftpList(tabId, target);
    },
    [tabId, isFtp],
  );

  const comparisonOffline = (leftKind === "remote" || rightKind === "remote") && status !== "connected";
  const scanConcurrency = isFtp && (leftKind === "remote" || rightKind === "remote") ? 1 : transferConcurrency;
  const comparisonCache = useMemo(() => new ComparisonCache(),
    [tabId, isFtp, connectSeq, comparisonOffline, includeEntry]);
  const currentDirectory = syncParents?.at(-1)?.child;
  useEffect(() => {
    if (!compare || loadingLocal || loadingRemote || comparisonOffline) {
      setComparison(null);
      return;
    }
    const controller = new AbortController();
    void compareDirectories(
      localEntries, remoteEntries, includeEntry,
      (side, path) => listDirectory(side === "left" ? leftKind : rightKind, path, true),
      (side, entry) => {
        const kind = side === "left" ? leftKind : rightKind;
        return api.readComparisonFile(tabId, kind === "local" ? "local" : isFtp ? "ftp" : "sftp", entry.path, entry.size);
      },
      controller.signal, setComparison, comparisonCache, scanConcurrency, currentDirectory,
    );
    return () => controller.abort();
  }, [compare, localEntries, remoteEntries, includeEntry, listDirectory, leftKind, rightKind,
    loadingLocal, loadingRemote, comparisonOffline, comparisonCache, scanConcurrency, tabId, isFtp, currentDirectory]);

  const applyLocal = useCallback((res: DirListing, silent = false) => {
    setLocalPath(res.path);
    localPathRef.current = res.path;
    setLocalInput(res.path);
    setLocalEntries(res.entries);
    if (!silent) {
      setLocalSelected(new Set());
      localAnchorRef.current = null;
    }
  }, []);

  const applyRemote = useCallback((res: DirListing, silent = false) => {
    setRemotePath(res.path);
    remotePathRef.current = res.path;
    setRemoteInput(res.path);
    setRemoteEntries(res.entries);
    if (!silent) {
      setRemoteSelected(new Set());
      remoteAnchorRef.current = null;
    }
  }, []);

  const loadLocal = useCallback(
    async (target: string, silent = false, kindOverride?: "local" | "remote") => {
      if (syncing.current) return;
      const revision = syncRevision.current;
      const kind = kindOverride ?? leftKindRef.current;
      if (kind === "remote") {
        if (status === "connecting") {
          if (!silent) {
            setLocalError(isFtp ? "正在连接 FTP 服务器..." : "正在建立 SSH 连接，请稍候...");
          }
          return;
        }
        if (status === "disconnected") {
          if (!silent) {
            setLocalError(error ? `连接已断开：${error}` : "连接已断开，请点击右上角「重连」");
          }
          return;
        }
      }
      if (!silent) {
        setLocalError(null);
        setLoadingLocal(true);
      }
      try {
        const res = await listDirectory(kind, target);
        if (revision === syncRevision.current) applyLocal(res, silent);
      } catch (e) {
        if (revision !== syncRevision.current) return;
        if (kind === "local" && target && (!localPathRef.current || kindOverride)) {
          try {
            const fallback = await api.localList("");
            applyLocal(fallback, silent);
            setLocalError(`初始本地目录不存在，已回退到主目录`);
            return;
          } catch {
            // ignore
          }
        }
        if (!silent) setLocalError(String(e));
      } finally {
        if (!silent) setLoadingLocal(false);
      }
    },
    [listDirectory, applyLocal, status, isFtp, error],
  );

  const loadRemote = useCallback(
    async (target: string, silent = false, kindOverride?: "local" | "remote") => {
      if (syncing.current) return;
      const revision = syncRevision.current;
      const kind = kindOverride ?? rightKindRef.current;
      if (kind === "remote") {
        if (status === "connecting") {
          if (!silent) {
            setRemoteError(isFtp ? "正在连接 FTP 服务器..." : "正在建立 SSH 连接，请稍候...");
          }
          return;
        }
        if (status === "disconnected") {
          if (!silent) {
            setRemoteError(error ? `连接已断开：${error}` : "连接已断开，请点击右上角「重连」");
          }
          return;
        }
      }
      if (!silent) {
        setRemoteError(null);
        setLoadingRemote(true);
      }
      try {
        const res = await listDirectory(kind, target);
        if (revision === syncRevision.current) applyRemote(res, silent);
      } catch (e) {
        if (revision !== syncRevision.current) return;
        if (kind === "local" && target && (!remotePathRef.current || kindOverride)) {
          try {
            const fallback = await api.localList("");
            applyRemote(fallback, silent);
            setRemoteError(`初始本地目录不存在，已回退到主目录`);
            return;
          } catch {
            // ignore
          }
        }
        if (!silent) setRemoteError(String(e));
      } finally {
        if (!silent) setLoadingRemote(false);
      }
    },
    [listDirectory, applyRemote, status, isFtp, error],
  );

  const refreshComparison = useCallback(() => {
    if (syncing.current) return;
    comparisonCache.invalidate(...[localPathRef.current, remotePathRef.current].filter(Boolean));
    if (localPathRef.current) void loadLocal(localPathRef.current);
    if (remotePathRef.current) void loadRemote(remotePathRef.current);
  }, [comparisonCache, loadLocal, loadRemote]);

  useEffect(() => {
    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId !== tabId) return;
      refreshComparison();
    };
    window.addEventListener("shellx:refresh-sftp", onRefresh);
    return () => window.removeEventListener("shellx:refresh-sftp", onRefresh);
  }, [tabId, refreshComparison]);

  const togglePaneKind = (side: "local" | "remote") => {
    if (syncing.current) return;
    setSyncParents(null);
    if (side === "local") {
      const next: "local" | "remote" = leftKind === "local" ? "remote" : "local";
      setLeftKind(next);
      leftKindRef.current = next;
      void loadLocal(
        next === "local" ? (session.startDirectoryLocal ?? "") : (session.startDirectory ?? ""),
        false,
        next,
      );
    } else {
      const next: "local" | "remote" = rightKind === "local" ? "remote" : "local";
      setRightKind(next);
      rightKindRef.current = next;
      void loadRemote(
        next === "local" ? (session.startDirectoryLocal ?? "") : (session.startDirectory ?? ""),
        false,
        next,
      );
    }
  };

  // FTP-only connection lifecycle
  useEffect(() => {
    if (!isFtp) return;
    let cancelled = false;
    onStatusChange("connecting");
    setRemoteError(null);
    api
      .ftpConnect(tabId, session)
      .then(() => {
        if (cancelled) return;
        onStatusChange("connected");
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = String(err);
        setRemoteError(msg);
        onStatusChange("disconnected", msg);
      });
    return () => {
      cancelled = true;
    };
  }, [isFtp, tabId, connectSeq]);

  useEffect(() => {
    if (!activated) return;
    if (!localPath) {
      loadLocal(session.startDirectoryLocal ?? "");
    }
  }, [activated, localPath, loadLocal, session.startDirectoryLocal]);

  useEffect(() => {
    if (!activated) return;
    if (status === "connected") {
      setRemoteError(null);
      if (!remotePath) {
        loadRemote(session.startDirectory ?? "");
      }
    } else if (status === "disconnected" && error) {
      setRemoteError(`连接失败：${error}`);
    }
  }, [activated, status, error, remotePath, loadRemote, session.startDirectory]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<TransferProgress>("sftp:progress", (event) => {
      const item = event.payload;
      if (item.tabId !== tabId) return;
      setTransferMinimized(false);
      const groupId = activeGroupIdRef.current;
      if (groupId && item.done && !item.error && !refreshedGroupsRef.current.has(groupId)) {
        refreshedGroupsRef.current.add(groupId);
        if (activeTargetSideRef.current === "remote" && remotePathRef.current) {
          void loadRemote(remotePathRef.current, true);
        } else if (activeTargetSideRef.current === "local" && localPathRef.current) {
          void loadLocal(localPathRef.current, true);
        }
      }
      setTransferGroups((prev) => {
        if (groupId) {
          const gIdx = prev.findIndex((g) => g.id === groupId);
          if (gIdx >= 0) {
            const group = prev[gIdx];
            const cIdx = group.children.findIndex((c) => c.transferId === item.transferId);
            const nextChildren =
              cIdx >= 0
                ? group.children.map((c, i) => (i === cIdx ? item : c))
                : [...group.children, item];
            const next = [...prev];
            next[gIdx] = { ...group, children: nextChildren };
            return next;
          }
        }

        const idx = prev.findIndex((g) => !g.isDir && g.id === item.transferId);
        const fileGroup: TransferGroup = {
          id: item.transferId,
          name: item.fileName,
          isDir: false,
          direction: item.direction,
          done: item.done,
          error: item.error,
          children: [item],
        };
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = fileGroup;
          return next;
        }
        return [fileGroup, ...prev].slice(0, 50);
      });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [tabId, loadLocal, loadRemote]);

  const beginDirTransferGroup = (name: string, direction: "upload" | "download"): string => {
    const id = `dir_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    activeGroupIdRef.current = id;
    setTransferMinimized(false);
    setTransferGroups((prev) =>
      [
        {
          id,
          name,
          isDir: true,
          direction,
          done: false,
          children: [],
        },
        ...prev,
      ].slice(0, 50),
    );
    return id;
  };

  const finishDirTransferGroup = (id: string, err?: string) => {
    if (activeGroupIdRef.current === id) activeGroupIdRef.current = null;
    setTransferGroups((prev) =>
      prev.map((g) => (g.id === id ? { ...g, done: true, error: err } : g)),
    );
  };

  const toggleGroupExpand = (id: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const transferBetween = async (
    fromSide: "local" | "remote",
    entries: FileEntry[],
    replaceTarget?: FileEntry,
  ) => {
    const toSide: "local" | "remote" = fromSide === "local" ? "remote" : "local";
    const fromKind = fromSide === "local" ? leftKind : rightKind;
    const toKind = toSide === "local" ? leftKind : rightKind;
    const targetBase = toSide === "local" ? localPath : remotePath;
    if (replaceTarget && (!targetBase || entries.length !== 1 || entries[0].name !== replaceTarget.name)) {
      throw new Error("对比文件已变化，请重新打开对比窗口");
    }
    if (!targetBase || entries.length === 0) return;

    const setErr = toSide === "local" ? setLocalError : setRemoteError;
    const reloadTarget = () =>
      toSide === "local" ? loadLocal(targetBase, true) : loadRemote(targetBase, true);
    const dirLabel: "upload" | "download" = fromSide === "local" ? "upload" : "download";

    setErr(null);
    activeTargetSideRef.current = toSide;
    let currentGroupId: string | null = null;
    try {
      for (const entry of entries) {
        const dst = replaceTarget?.path ?? (toKind === "local"
            ? joinLocal(targetBase, entry.name)
            : joinRemote(targetBase, entry.name));
        if (entry.isDir) {
          currentGroupId = beginDirTransferGroup(entry.name, dirLabel);
        } else {
          activeGroupIdRef.current = null;
        }

        if (fromKind === "local" && toKind === "remote") {
          if (entry.isDir) {
            if (isFtp) await api.ftpUploadDir(tabId, entry.path, dst, excludePatterns);
            else
              await api.sftpUploadDir(
                tabId,
                entry.path,
                dst,
                transferConcurrency,
                excludePatterns,
              );
          } else {
            if (isFtp) await api.ftpUpload(tabId, entry.path, dst, !!replaceTarget);
            else await api.sftpUpload(tabId, entry.path, dst, !!replaceTarget);
          }
        } else if (fromKind === "remote" && toKind === "local") {
          if (entry.isDir) {
            if (isFtp) await api.ftpDownloadDir(tabId, entry.path, dst, excludePatterns);
            else
              await api.sftpDownloadDir(
                tabId,
                entry.path,
                dst,
                transferConcurrency,
                excludePatterns,
              );
          } else {
            if (isFtp) await api.ftpDownload(tabId, entry.path, dst, !!replaceTarget);
            else await api.sftpDownload(tabId, entry.path, dst, !!replaceTarget);
          }
        } else if (fromKind === "local" && toKind === "local") {
          await api.localCopy(
            tabId,
            entry.path,
            dst,
            entry.isDir,
            transferConcurrency,
            excludePatterns,
          );
        } else {
          if (isFtp) {
            throw new Error("FTP 暂不支持远程到远程直接复制");
          }
          await api.sftpCopy(
            tabId,
            entry.path,
            dst,
            entry.isDir,
            transferConcurrency,
            excludePatterns,
          );
        }

        if (currentGroupId) {
          finishDirTransferGroup(currentGroupId);
          currentGroupId = null;
        }
        comparisonCache.invalidate(dst);
        await reloadTarget();
      }
    } catch (e) {
      const msg = String(e);
      if (currentGroupId) finishDirTransferGroup(currentGroupId, msg);
      if (replaceTarget) {
        comparisonCache.invalidate(replaceTarget.path);
        await reloadTarget();
        throw e;
      }
      setErr(`传输失败: ${msg}`);
    }
  };

  const handleUploadMany = (entries: FileEntry[]) => transferBetween("local", entries);
  const handleDownloadMany = (entries: FileEntry[]) => transferBetween("remote", entries);
  const handleUpload = (entry: FileEntry) => handleUploadMany([entry]);
  const handleDownload = (entry: FileEntry) => handleDownloadMany([entry]);

  const filePairs = useMemo(() => {
    const right = new Map(remoteEntries.filter((e) => !e.isDir).map((e) => [e.name, e]));
    const pairs = new Map<string, [DiffSource, DiffSource]>();
    const remoteProtocol = isFtp ? "ftp" : "sftp";
    for (const entry of localEntries) {
      const other = right.get(entry.name);
      if (!entry.isDir && other) {
        pairs.set(entry.name, [
          { entry, protocol: leftKind === "local" ? "local" : remoteProtocol },
          { entry: other, protocol: rightKind === "local" ? "local" : remoteProtocol },
        ]);
      }
    }
    return pairs;
  }, [localEntries, remoteEntries, leftKind, rightKind, isFtp]);

  const openEntry = (side: "local" | "remote", entry: FileEntry) => {
    if (entry.isDir) return enterDir(side, entry);
    const pair = compare && filePairs.get(entry.name);
    if (pair) return setDiffSources(pair);
    return side === "local" ? handleUpload(entry) : handleDownload(entry);
  };

  const entryTitle = (entry: FileEntry) => {
    if (entry.isDir) return "双击进入目录";
    if (compare && filePairs.has(entry.name)) return "双击对比文件内容，右键可传输";
    return "双击传输到另一侧，右键更多操作";
  };

  const navigatePair = async (left: string, right: string, parents: SyncParent[]) => {
    if (syncing.current || loadingLocal || loadingRemote) return;
    syncing.current = true;
    // Ignore pending background refreshes of the previous directories.
    syncRevision.current++;
    setLoadingLocal(true);
    setLoadingRemote(true);
    setLocalError(null);
    setRemoteError(null);
    try {
      const [a, b] = await Promise.allSettled([
        listDirectory(leftKind, left),
        listDirectory(rightKind, right),
      ]);
      if (a.status === "rejected") setLocalError(String(a.reason));
      if (b.status === "rejected") setRemoteError(String(b.reason));
      if (a.status === "fulfilled" && b.status === "fulfilled") {
        applyLocal(a.value);
        applyRemote(b.value);
        setSyncParents(parents);
      }
    } finally {
      syncing.current = false;
      setLoadingLocal(false);
      setLoadingRemote(false);
    }
  };

  const navigateSingle = async (side: "local" | "remote", target: string, reason: string) => {
    if (syncing.current) return;
    const load = side === "local" ? loadLocal : loadRemote;
    if (syncBrowse && target !== (side === "local" ? localPath : remotePath)) {
      if (loadingLocal || loadingRemote) return;
      const proceed = await ask(reason + "，是否退出同步浏览并仅切换当前侧？", {
        title: "同步浏览",
        okLabel: "退出并切换",
        cancelLabel: "取消",
      });
      if (!proceed) {
        if (side === "local") setLocalInput(localPath);
        else setRemoteInput(remotePath);
        return;
      }
      setSyncParents(null);
    }
    await load(target);
  };

  const navigateParent = (side: "local" | "remote") => {
    if (syncParents?.length) {
      const { left, right } = syncParents[syncParents.length - 1];
      return navigatePair(left, right, syncParents.slice(0, -1));
    }
    const [kind, path] = side === "local" ? [leftKind, localPath] : [rightKind, remotePath];
    if (!path) return;
    const parent = kind === "local" ? parentLocalPath(path) : parentRemotePath(path);
    if (parent !== path) return navigateSingle(side, parent, "已到同步起始目录");
  };

  const enterDir = (side: "local" | "remote", entry: FileEntry) => {
    if (!syncParents) return navigateSingle(side, entry.path, "");
    const others = side === "local" ? remoteEntries : localEntries;
    const match = others.find((item) => item.isDir && item.name === entry.name);
    if (!match) return navigateSingle(side, entry.path, "另一侧没有同名目录");
    return navigatePair(
      side === "local" ? entry.path : match.path,
      side === "remote" ? entry.path : match.path,
      [...syncParents, {
        left: localPath, right: remotePath,
        child: side === "local" ? [entry, match] : [match, entry],
      }],
    );
  };

  const handleMkdir = (side: "local" | "remote") => {
    const kind = side === "local" ? leftKind : rightKind;
    setPromptModal({
      title: kind === "local" ? "新建本地文件夹" : "新建远程文件夹",
      value: "",
      onConfirm: async (name) => {
        if (!name.trim()) return;
        const basePath = side === "local" ? localPath : remotePath;
        if (!basePath) return;
        try {
          if (kind === "local") {
            await api.localMkdir(joinLocal(basePath, name.trim()));
          } else {
            const target = joinRemote(basePath, name.trim());
            if (isFtp) await api.ftpMkdir(tabId, target);
            else await api.sftpMkdir(tabId, target);
          }
          comparisonCache.invalidate(kind === "local" ? joinLocal(basePath, name.trim()) : joinRemote(basePath, name.trim()));
          if (side === "local") await loadLocal(basePath);
          else await loadRemote(basePath);
        } catch (e) {
          if (side === "local") setLocalError(String(e));
          else setRemoteError(String(e));
        }
      },
    });
  };

  const handleRename = (side: "local" | "remote", entry: FileEntry) => {
    const kind = side === "local" ? leftKind : rightKind;
    const basePath = side === "local" ? localPath : remotePath;
    setPromptModal({
      title: `重命名「${entry.name}」`,
      value: entry.name,
      onConfirm: async (nextName) => {
        if (!nextName.trim() || nextName.trim() === entry.name) return;
        try {
          if (kind === "local") {
            await api.localRename(entry.path, joinLocal(basePath, nextName.trim()));
          } else {
            const nextPath = joinRemote(basePath, nextName.trim());
            if (isFtp) await api.ftpRename(tabId, entry.path, nextPath);
            else await api.sftpRename(tabId, entry.path, nextPath);
          }
          comparisonCache.invalidate(entry.path);
          comparisonCache.invalidate(kind === "local" ? joinLocal(basePath, nextName.trim()) : joinRemote(basePath, nextName.trim()));
          if (side === "local") await loadLocal(basePath);
          else await loadRemote(basePath);
        } catch (e) {
          if (side === "local") setLocalError(String(e));
          else setRemoteError(String(e));
        }
      },
    });
  };

  const handleDeleteMany = async (side: "local" | "remote", entries: FileEntry[]) => {
    if (entries.length === 0) return;
    const kind = side === "local" ? leftKind : rightKind;
    const message =
      entries.length === 1
        ? `确定删除${entries[0].isDir ? "文件夹" : "文件"}「${entries[0].name}」吗？`
        : `确定删除选中的 ${entries.length} 个项目吗？`;
    const confirmed = await ask(message, {
      title: "确认删除",
      kind: "warning",
      okLabel: "删除",
      cancelLabel: "取消",
    });
    if (!confirmed) return;

    deleteCancelRef.current = false;
    try {
      for (let i = 0; i < entries.length; i++) {
        if (deleteCancelRef.current) break;
        const entry = entries[i];
        const label =
          entries.length === 1
            ? `正在删除「${entry.name}」...`
            : `正在删除 (${i + 1}/${entries.length})「${entry.name}」...`;
        setDeletingState({ side, label });

        if (kind === "local") {
          await api.localDelete(entry.path, entry.isDir);
        } else if (isFtp) {
          await api.ftpDelete(tabId, entry.path, entry.isDir);
        } else {
          await api.sftpDelete(tabId, entry.path, entry.isDir);
        }
        comparisonCache.invalidate(entry.path);
      }
      if (side === "local") await loadLocal(localPath);
      else await loadRemote(remotePath);
    } catch (e) {
      if (side === "local") setLocalError(String(e));
      else setRemoteError(String(e));
    } finally {
      setDeletingState((prev) => (prev?.side === side ? null : prev));
    }
  };

  const handleEditInNotepad = async (side: "local" | "remote", entry: FileEntry) => {
    if (entry.isDir) return;
    const kind = side === "local" ? leftKind : rightKind;
    try {
      await api.openInNotepad(tabId, kind, session.protocol, entry.path);
    } catch (e) {
      if (side === "local") setLocalError(String(e));
      else setRemoteError(`打开记事本失败: ${e}`);
    }
  };

  const handleRowClick = (
    e: React.MouseEvent,
    side: "local" | "remote",
    entry: FileEntry,
  ) => {
    e.stopPropagation();
    if (justDraggedRef.current) return;

    const list = side === "local" ? sortedLocal : sortedRemote;
    const setSelected = side === "local" ? setLocalSelected : setRemoteSelected;
    const anchorRef = side === "local" ? localAnchorRef : remoteAnchorRef;

    if (e.shiftKey && anchorRef.current) {
      const anchorIdx = list.findIndex((item) => item.path === anchorRef.current);
      const targetIdx = list.findIndex((item) => item.path === entry.path);
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const [start, end] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const rangePaths = list.slice(start, end + 1).map((item) => item.path);
        setSelected((prev) =>
          e.ctrlKey || e.metaKey ? new Set([...prev, ...rangePaths]) : new Set(rangePaths),
        );
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return next;
      });
      anchorRef.current = entry.path;
      return;
    }

    setSelected(new Set([entry.path]));
    anchorRef.current = entry.path;
  };

  const handleWrapMouseDown = (e: React.MouseEvent, side: "local" | "remote") => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("thead")) return;

    const wrap = side === "local" ? localWrapRef.current : remoteWrapRef.current;
    if (!wrap) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const additive = e.ctrlKey || e.metaKey;
    const baseSelected = new Set(side === "local" ? localSelected : remoteSelected);
    const setSelected = side === "local" ? setLocalSelected : setRemoteSelected;
    let dragging = false;

    const onMouseMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 5) return;
        dragging = true;
      }

      const left = Math.min(startX, ev.clientX);
      const top = Math.min(startY, ev.clientY);
      const right = Math.max(startX, ev.clientX);
      const bottom = Math.max(startY, ev.clientY);
      setMarquee({ left, top, width: right - left, height: bottom - top });

      const wrapRect = wrap.getBoundingClientRect();
      const next = additive ? new Set(baseSelected) : new Set<string>();
      const rows = wrap.querySelectorAll<HTMLTableRowElement>("tbody tr[data-entry-path]");
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom < wrapRect.top || rect.top > wrapRect.bottom) continue;
        if (rect.bottom >= top && rect.top <= bottom) {
          const entryPath = row.dataset.entryPath;
          if (entryPath) next.add(entryPath);
        }
      }
      setSelected(next);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (dragging) {
        setMarquee(null);
        justDraggedRef.current = true;
        requestAnimationFrame(() => {
          justDraggedRef.current = false;
        });
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleSplitterMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const container = panesRef.current;
    if (!container) return;

    setResizingSplit(true);
    let latestRatio = splitRatio;

    const onMouseMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      latestRatio = Math.min(80, Math.max(20, pct));
      setSplitRatio(latestRatio);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setResizingSplit(false);
      persistSettingsPatch({ sftpSplitRatio: Number(latestRatio.toFixed(2)) });
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const resetSplitRatio = () => {
    setSplitRatio(50);
    persistSettingsPatch({ sftpSplitRatio: 50 });
  };

  const handleTransferSplitterMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = transferHeight;
    let latestHeight = startHeight;
    setResizingTransfer(true);

    const onMouseMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      latestHeight = Math.min(480, Math.max(80, Math.round(startHeight + delta)));
      setTransferHeight(latestHeight);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setResizingTransfer(false);
      persistSettingsPatch({ transferPanelHeight: latestHeight });
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const resetTransferHeight = () => {
    setTransferHeight(190);
    persistSettingsPatch({ transferPanelHeight: 190 });
  };

  const openContextMenu = (
    e: React.MouseEvent,
    side: "local" | "remote",
    entry: FileEntry | null,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (entry) {
      const selected = side === "local" ? localSelected : remoteSelected;
      if (!selected.has(entry.path)) {
        if (side === "local") {
          setLocalSelected(new Set([entry.path]));
          localAnchorRef.current = entry.path;
        } else {
          setRemoteSelected(new Set([entry.path]));
          remoteAnchorRef.current = entry.path;
        }
      }
    }
    setCtxMenu({ side, x: e.clientX, y: e.clientY, entry });
  };

  const ctxTargets = useMemo(() => {
    if (!ctxMenu?.entry) return [];
    const list = ctxMenu.side === "local" ? sortedLocal : sortedRemote;
    const selected = ctxMenu.side === "local" ? localSelected : remoteSelected;
    const matched = list.filter((item) => selected.has(item.path));
    return matched.length > 0 ? matched : [ctxMenu.entry];
  }, [ctxMenu, sortedLocal, sortedRemote, localSelected, remoteSelected]);
  const contextPair = ctxTargets.length === 1 ? filePairs.get(ctxTargets[0].name) : undefined;

  return (
    <div className="pane-slot" style={{ display: visible ? "flex" : "none" }}>
      <div className="sftp-root">
        {compare && (
          <div className="sftp-comparison">
            <strong aria-live="polite">
              {comparisonOffline ? "等待连接" : !comparison ? "读取目录中…" :
                `${comparison.running ? `扫描中（${scanConcurrency} 路）` : "对比完成"} · 本次扫描 ${comparison.listedNow} 对子目录 · 校验 ${comparison.checkedNow} 对文件 · ${comparison.count} 项差异`}
            </strong>
            {comparison && comparison.reused > 0 && <span>已复用 {comparison.reused} 项</span>}
            <button
              className="sync-pill"
              title="重新对比当前两侧目录及其子目录，保留其他目录的缓存 (F5)"
              disabled={loadingLocal || loadingRemote || comparisonOffline}
              onClick={refreshComparison}
            >
              <RefreshCw size={13} />
              刷新对比 (F5)
            </button>
            <label>
              <input
                type="checkbox"
                checked={onlyDifferences}
                onChange={(e) => setOnlyDifferences(e.target.checked)}
              />
              只看差异
            </label>
            {comparison && comparison.errors.size > 0 && (
              <span className="sftp-diff type" title={Array.from(comparison.errors.values()).join("\n")}>
                {comparison.errors.size} 项未完整对比
              </span>
            )}
            <span>含子目录 · 忽略修改时间 · 双击同名文件查看差异</span>
          </div>
        )}
        <div
          ref={panesRef}
          className="sftp-panes"
          style={{ gridTemplateColumns: `minmax(0, ${splitRatio}%) 5px minmax(0, 1fr)` }}
        >
          {/* Left Pane */}
          <section className="sftp-pane">
            <div className="sftp-pane-header">
              <button
                className={`sftp-pane-label clickable ${leftKind === "remote" ? "remote" : ""}`}
                onClick={() => togglePaneKind("local")}
                title="点击切换本地 / 远程（支持 本地-远程 / 远程-远程 / 远程-本地 / 本地-本地）"
              >
                {leftKind === "local" ? "本地" : isFtp ? "FTP" : "远程"} ⇄
              </button>
              <input
                className="sftp-path-input"
                value={localInput}
                onChange={(e) => setLocalInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void navigateSingle("local", localInput, "手动跳转将离开当前同步路径");
                }}
              />
              <button
                className={`sync-pill ${syncBrowse ? "active" : ""}`}
                disabled={!localPath || !remotePath || loadingLocal || loadingRemote}
                title="以当前两侧目录为起点，同步进入同名子目录或返回上级。越过起点前会询问是否退出同步。"
                onClick={() => setSyncParents(syncBrowse ? null : [])}
              >
                <Link2 size={13} />
                同步浏览
              </button>
              <button
                className={`sync-pill ${compare ? "active" : ""}`}
                aria-pressed={compare}
                disabled={!compare && (!localPath || !remotePath || loadingLocal || loadingRemote)}
                title="递归比较目录，同大小文件会读取内容并校验 SHA-256，忽略修改时间"
                onClick={() => {
                  if (!compare) setPairSort({ side: "local", sort: localSort });
                  setCompare(!compare);
                  setOnlyDifferences(false);
                }}
              >
                <Columns2 size={13} />
                差异对比
              </button>
              {(hiddenEntriesList.length > 0 || globalExcludePatterns.length > 0) && (
                <button
                  className={`sync-pill ${showManualHidden ? "active" : ""}`}
                  title={
                    showManualHidden
                      ? "当前已显示排除文件，点击重新隐藏"
                      : "点击在列表中显示排除文件并打标签"
                  }
                  onClick={() => setShowManualHidden((v) => !v)}
                >
                  {showManualHidden ? <Eye size={13} /> : <EyeOff size={13} />}
                  {hiddenEntriesList.length > 0
                    ? `排除文件 (${hiddenEntriesList.length})`
                    : "全局排除"}
                </button>
              )}
            </div>

            <div className="sftp-table-shell">
              {localError && (
                <div className="sftp-error" role="alert">
                  <span className="sftp-error-text">{localError}</span>
                  <button
                    className="sftp-error-close"
                    onClick={() => setLocalError(null)}
                    title="关闭提示"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
              {(loadingLocal || deletingState?.side === "local") && (
                <div className="pane-loading-overlay">
                  <Loader2 size={20} className="spin" />
                  <span>
                    {deletingState?.side === "local"
                      ? deletingState.label
                      : "正在加载本地目录..."}
                  </span>
                  {deletingState?.side === "local" && (
                    <span className="pane-loading-hint">按 Esc 关闭等待</span>
                  )}
                </div>
              )}
              <div
                ref={localWrapRef}
                className="sftp-table-wrap"
                onMouseDown={(e) => handleWrapMouseDown(e, "local")}
                onClick={() => {
                  if (!justDraggedRef.current) setLocalSelected(new Set());
                }}
                onContextMenu={(e) => openContextMenu(e, "local", null)}
              >
                <table className={compare ? "sftp-table aligned" : "sftp-table"}>
                <thead>
                  <tr>
                    <th onClick={() => changeSort("local", "name")}>
                      <span className="th-inner">
                        <SortIcon active={leftSort.key === "name"} dir={leftSort.dir} />
                        名称
                      </span>
                    </th>
                    <th
                      style={{ width: 96 }}
                      onClick={() => changeSort("local", "size")}
                    >
                      <span className="th-inner">
                        <SortIcon active={leftSort.key === "size"} dir={leftSort.dir} />
                        大小
                      </span>
                    </th>
                    <th
                      style={{ width: 162 }}
                      onClick={() => changeSort("local", "modified")}
                    >
                      <span className="th-inner">
                        <SortIcon active={leftSort.key === "modified"} dir={leftSort.dir} />
                        修改时间
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {localPath && (
                    <tr onDoubleClick={() => navigateParent("local")}>
                      <td>
                        <div className="sftp-name-cell">
                          <Folder
                            size={15}
                            fill="var(--folder-gold)"
                            color="var(--folder-gold)"
                            style={{ flexShrink: 0 }}
                          />
                          <span className="sftp-name-text">..</span>
                        </div>
                      </td>
                      <td className="sftp-size-col" />
                      <td className="sftp-time-col" />
                    </tr>
                  )}
                  {leftRows.map((entry, index) => {
                    if (!entry) return <tr key={`gap-${index}`} aria-hidden="true"><td colSpan={3} /></tr>;
                    const diff = differences?.get(entry.name);
                    const isManualHidden =
                      leftKind === "local" && normalizeLocalKey(entry.path) in localHiddenMap;
                    const isRuleHidden = matchesExcludePattern(entry.name, globalExcludePatterns);
                    const isHidden = isHiddenEntry(entry.name) || isManualHidden || isRuleHidden;
                    return (
                    <tr
                      key={entry.path}
                      data-entry-path={entry.path}
                      className={[
                        localSelected.has(entry.path) ? "selected" : "",
                        isHidden ? "hidden-entry" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={(e) => handleRowClick(e, "local", entry)}
                      onDoubleClick={() => openEntry("local", entry)}
                      onContextMenu={(e) => openContextMenu(e, "local", entry)}
                      title={entryTitle(entry)}
                    >
                      <td>
                        <div className="sftp-name-cell">
                          {entry.isDir ? (
                            <Folder
                              size={15}
                              fill="var(--folder-gold)"
                              color="var(--folder-gold)"
                              style={{ flexShrink: 0 }}
                            />
                          ) : (
                            <File size={15} color="#8a8a8a" style={{ flexShrink: 0 }} />
                          )}
                          <span className="sftp-name-text">{entry.name}</span>
                          {diff && <span className={`sftp-diff ${diff}`} title={comparison?.errors.get(entry.name)}>{differenceLabels[diff]}</span>}
                          {isManualHidden && <span className="hidden-tag">已排除</span>}
                          {!isManualHidden && isRuleHidden && (
                            <span className="hidden-tag">全局排除</span>
                          )}
                        </div>
                      </td>
                      <td className="sftp-size-col">{formatSize(entry.size, entry.isDir)}</td>
                      <td className="sftp-time-col">{formatTime(entry.modified)}</td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </div>
          </section>

          <div
            className={`sftp-splitter ${resizingSplit ? "active" : ""}`}
            onMouseDown={handleSplitterMouseDown}
            onDoubleClick={resetSplitRatio}
            title="拖动调整左右面板宽度，双击恢复 50/50"
          />

          {/* Right Pane */}
          <section className="sftp-pane">
            <div className="sftp-pane-header">
              <button
                className={`sftp-pane-label clickable ${rightKind === "remote" ? "remote" : ""}`}
                onClick={() => togglePaneKind("remote")}
                title="点击切换本地 / 远程（支持 本地-远程 / 远程-远程 / 远程-本地 / 本地-本地）"
              >
                {rightKind === "local" ? "本地" : isFtp ? "FTP" : "远程"} ⇄
              </button>
              <input
                className="sftp-path-input"
                value={remoteInput}
                onChange={(e) => setRemoteInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void navigateSingle("remote", remoteInput, "手动跳转将离开当前同步路径");
                }}
              />
              <button className="icon-btn" title="刷新" onClick={() => loadRemote(remotePath)}>
                <RefreshCw size={14} />
              </button>
              <button className="icon-btn" title="新建文件夹" onClick={() => handleMkdir("remote")}>
                <FolderPlus size={14} />
              </button>
              <button
                className={`sync-pill ${showHidden ? "active" : ""}`}
                title={showHidden ? "当前显示隐藏文件（.开头），点击隐藏" : "当前已隐藏 .开头文件，点击显示"}
                onClick={toggleShowHidden}
              >
                {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
                隐藏文件
              </button>
            </div>

            <div className="sftp-table-shell">
              {remoteError && (
                <div className="sftp-error" role="alert">
                  <span className="sftp-error-text">{remoteError}</span>
                  <button
                    className="sftp-error-close"
                    onClick={() => setRemoteError(null)}
                    title="关闭提示"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
              {(loadingRemote || status === "connecting" || deletingState?.side === "remote") && (
                <div className="pane-loading-overlay">
                  <Loader2 size={20} className="spin" />
                  <span>
                    {deletingState?.side === "remote"
                      ? deletingState.label
                      : status === "connecting"
                        ? isFtp
                          ? "正在连接 FTP..."
                          : "正在连接 SSH..."
                        : "正在加载远程目录..."}
                  </span>
                  {deletingState?.side === "remote" && (
                    <span className="pane-loading-hint">按 Esc 关闭等待</span>
                  )}
                </div>
              )}
              <div
                ref={remoteWrapRef}
                className="sftp-table-wrap"
                onMouseDown={(e) => handleWrapMouseDown(e, "remote")}
                onClick={() => {
                  if (!justDraggedRef.current) setRemoteSelected(new Set());
                }}
                onContextMenu={(e) => openContextMenu(e, "remote", null)}
              >
                <table className={compare ? "sftp-table aligned" : "sftp-table"}>
                <thead>
                  <tr>
                    <th onClick={() => changeSort("remote", "name")}>
                      <span className="th-inner">
                        <SortIcon active={rightSort.key === "name"} dir={rightSort.dir} />
                        名称
                      </span>
                    </th>
                    <th
                      style={{ width: 96 }}
                      onClick={() => changeSort("remote", "size")}
                    >
                      <span className="th-inner">
                        <SortIcon active={rightSort.key === "size"} dir={rightSort.dir} />
                        大小
                      </span>
                    </th>
                    <th
                      style={{ width: 162 }}
                      onClick={() => changeSort("remote", "modified")}
                    >
                      <span className="th-inner">
                        <SortIcon active={rightSort.key === "modified"} dir={rightSort.dir} />
                        修改时间
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {remotePath && (
                    <tr onDoubleClick={() => navigateParent("remote")}>
                      <td>
                        <div className="sftp-name-cell">
                          <Folder
                            size={15}
                            fill="var(--folder-gold)"
                            color="var(--folder-gold)"
                            style={{ flexShrink: 0 }}
                          />
                          <span className="sftp-name-text">..</span>
                        </div>
                      </td>
                      <td className="sftp-size-col" />
                      <td className="sftp-time-col" />
                    </tr>
                  )}
                  {loadingRemote && remoteEntries.length === 0 ? (
                    <tr>
                      <td
                        colSpan={3}
                        style={{ textAlign: "center", padding: 28, color: "var(--text-muted)" }}
                      >
                        正在加载远程目录...
                      </td>
                    </tr>
                  ) : (
                    rightRows.map((entry, index) => {
                      if (!entry) return <tr key={`gap-${index}`} aria-hidden="true"><td colSpan={3} /></tr>;
                      const diff = differences?.get(entry.name);
                      const isManualHidden =
                        rightKind === "local" && normalizeLocalKey(entry.path) in localHiddenMap;
                      const isRuleHidden = matchesExcludePattern(entry.name, globalExcludePatterns);
                      const isHidden = isHiddenEntry(entry.name) || isManualHidden || isRuleHidden;
                      return (
                      <tr
                        key={entry.path}
                        data-entry-path={entry.path}
                        className={[
                          remoteSelected.has(entry.path) ? "selected" : "",
                          isHidden ? "hidden-entry" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={(e) => handleRowClick(e, "remote", entry)}
                        onDoubleClick={() => openEntry("remote", entry)}
                        onContextMenu={(e) => openContextMenu(e, "remote", entry)}
                        title={entryTitle(entry)}
                      >
                        <td>
                          <div className="sftp-name-cell">
                            {entry.isDir ? (
                              <Folder
                                size={15}
                                fill="var(--folder-gold)"
                                color="var(--folder-gold)"
                                style={{ flexShrink: 0 }}
                              />
                            ) : (
                              <File size={15} color="#8a8a8a" style={{ flexShrink: 0 }} />
                            )}
                            <span className="sftp-name-text">{entry.name}</span>
                            {diff && <span className={`sftp-diff ${diff}`} title={comparison?.errors.get(entry.name)}>{differenceLabels[diff]}</span>}
                            {isManualHidden && <span className="hidden-tag">已排除</span>}
                            {!isManualHidden && isRuleHidden && (
                              <span className="hidden-tag">全局排除</span>
                            )}
                          </div>
                        </td>
                        <td className="sftp-size-col">{formatSize(entry.size, entry.isDir)}</td>
                        <td className="sftp-time-col">{formatTime(entry.modified)}</td>
                      </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
              </div>
            </div>
          </section>
        </div>

        {(() => {
          const activeCount = transferGroups.filter((g) => !g.done && !g.error).length;
          const doneCount = transferGroups.filter((g) => g.done && !g.error).length;
          return (
            <div className={`transfer-panel ${transferMinimized ? "minimized" : ""}`}>
              {!transferMinimized && (
                <div
                  className={`transfer-splitter ${resizingTransfer ? "active" : ""}`}
                  onMouseDown={handleTransferSplitterMouseDown}
                  onDoubleClick={resetTransferHeight}
                  title="上下拖动调整传输面板高度，双击恢复默认高度"
                />
              )}
              <div
                className="transfer-header"
                onClick={() => setTransferMinimized((v) => !v)}
                title={transferMinimized ? "点击展开传输面板" : "点击最小化传输面板"}
              >
                <div className="transfer-header-left">
                  <span className="transfer-title">传输队列</span>
                  <span className="transfer-summary">
                    {transferGroups.length === 0
                      ? "暂无传输任务"
                      : `${activeCount > 0 ? `进行中 ${activeCount} · ` : ""}已完成 ${doneCount} / 共 ${transferGroups.length}`}
                  </span>
                </div>
                <div
                  className="transfer-header-actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  {doneCount > 0 && (
                    <button
                      className="transfer-action-btn"
                      onClick={() => {
                        setTransferGroups((prev) =>
                          prev.filter((g) => !g.done || Boolean(g.error)),
                        );
                      }}
                    >
                      清空已完成
                    </button>
                  )}
                  <button
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={transferMinimized ? "展开传输面板" : "最小化传输面板"}
                    onClick={() => setTransferMinimized((v) => !v)}
                  >
                    {transferMinimized ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                  </button>
                </div>
              </div>
              {!transferMinimized && (
                <div className="transfer-table-wrap" style={{ height: transferHeight }}>
                  <table className="transfer-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th style={{ width: 180 }}>进度</th>
                        <th style={{ width: 150 }}>大小</th>
                        <th style={{ width: 88 }}>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {transferGroups.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="transfer-empty-row">
                            暂无传输任务，双击或右键传输文件/文件夹即可在此查看进度
                          </td>
                        </tr>
                      ) : (
                        transferGroups.map((group) => {
                          const totalBytes = group.children.reduce((s, c) => s + c.total, 0);
                          const transferredBytes = group.children.reduce(
                            (s, c) => s + c.transferred,
                            0,
                          );
                          const childDone = group.children.filter((c) => c.done && !c.error).length;
                          const isErr =
                            Boolean(group.error) || group.children.some((c) => Boolean(c.error));
                          const errText =
                            group.error ?? group.children.find((c) => c.error)?.error ?? undefined;
                          const groupPct =
                            group.done && !isErr
                              ? 100
                              : totalBytes > 0
                                ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100))
                                : 0;
                          const statusText = isErr
                            ? "失败"
                            : group.done
                              ? "已完成"
                              : group.direction === "upload"
                                ? "上传中"
                                : "下载中";
                          const expanded = group.isDir && expandedGroups.has(group.id);

                          return (
                            <Fragment key={group.id}>
                              <tr
                                className={group.isDir ? "transfer-group-row" : ""}
                                onClick={
                                  group.isDir ? () => toggleGroupExpand(group.id) : undefined
                                }
                                title={group.isDir ? "点击展开/收起子文件明细" : group.name}
                              >
                                <td>
                                  <div className="transfer-name-cell">
                                    {group.isDir ? (
                                      <span className="transfer-chevron">
                                        {expanded ? (
                                          <ChevronDown size={13} />
                                        ) : (
                                          <ChevronRight size={13} />
                                        )}
                                      </span>
                                    ) : (
                                      <span className="transfer-chevron" />
                                    )}
                                    {group.direction === "upload" ? (
                                      <Upload
                                        size={12}
                                        color="var(--accent)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    ) : (
                                      <Download
                                        size={12}
                                        color="var(--success)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    )}
                                    {group.isDir && (
                                      <Folder
                                        size={13}
                                        fill="var(--folder-gold)"
                                        color="var(--folder-gold)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    )}
                                    <span className="sftp-name-text">{group.name}</span>
                                    {group.isDir && (
                                      <span className="transfer-count-badge">
                                        {childDone}/{group.children.length}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <div className="transfer-progress-cell">
                                    <div className="progress-track">
                                      <div
                                        className={`progress-fill ${isErr ? "error" : group.done ? "done" : ""}`}
                                        style={{ width: `${groupPct}%` }}
                                      />
                                    </div>
                                    <span className="transfer-pct">{groupPct}%</span>
                                  </div>
                                </td>
                                <td className="sftp-size-col">
                                  {formatSize(transferredBytes, false)} /{" "}
                                  {formatSize(totalBytes, false)}
                                </td>
                                <td
                                  className={`transfer-status ${isErr ? "error" : group.done ? "done" : "active"}`}
                                  title={errText}
                                >
                                  {statusText}
                                </td>
                              </tr>
                              {expanded &&
                                group.children.map((child) => {
                                  const rawPct =
                                    child.total > 0
                                      ? Math.min(
                                          100,
                                          Math.round((child.transferred / child.total) * 100),
                                        )
                                      : child.done
                                        ? 100
                                        : 0;
                                  const cPct = child.done ? 100 : Math.min(99, rawPct);
                                  const cErr = Boolean(child.error);
                                  const cStatus = cErr
                                    ? "失败"
                                    : child.done
                                      ? "已完成"
                                      : child.direction === "upload"
                                        ? "上传中"
                                        : "下载中";
                                  return (
                                    <tr key={child.transferId} className="transfer-child-row">
                                      <td title={child.fileName}>
                                        <div className="transfer-child-name">
                                          <File size={12} color="#8a8a8a" style={{ flexShrink: 0 }} />
                                          <span className="sftp-name-text">{child.fileName}</span>
                                        </div>
                                      </td>
                                      <td>
                                        <div className="transfer-progress-cell">
                                          <div className="progress-track">
                                            <div
                                              className={`progress-fill ${cErr ? "error" : child.done ? "done" : ""}`}
                                              style={{ width: `${cPct}%` }}
                                            />
                                          </div>
                                          <span className="transfer-pct">{cPct}%</span>
                                        </div>
                                      </td>
                                      <td className="sftp-size-col">
                                        {formatSize(child.transferred, false)} /{" "}
                                        {formatSize(child.total, false)}
                                      </td>
                                      <td
                                        className={`transfer-status ${cErr ? "error" : child.done ? "done" : "active"}`}
                                        title={child.error ?? undefined}
                                      >
                                        {cStatus}
                                      </td>
                                    </tr>
                                  );
                                })}
                            </Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {marquee && (
        <div
          className="sftp-marquee"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
          }}
        />
      )}

      {diffSources && visible && (
        <FileDiffDialog
          tabId={tabId}
          sources={diffSources}
          onClose={() => setDiffSources(null)}
          onTransfer={(from) => transferBetween(
            from === 0 ? "local" : "remote",
            [diffSources[from].entry],
            diffSources[1 - from].entry,
          )}
        />
      )}
      {ctxMenu && (
        <div
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextPair && (
            <button className="ctx-item" onClick={() => {
              setCtxMenu(null);
              setDiffSources(contextPair);
            }}>
              <Columns2 size={13} />
              对比文件
            </button>
          )}
          {ctxTargets.length > 0 && (
            <button
              className="ctx-item"
              style={{ fontWeight: 600 }}
              onClick={() => {
                const { side } = ctxMenu;
                const targets = [...ctxTargets];
                setCtxMenu(null);
                if (side === "local") handleUploadMany(targets);
                else handleDownloadMany(targets);
              }}
            >
              {ctxMenu.side === "local" ? <Upload size={13} /> : <Download size={13} />}
              {ctxTargets.length > 1 ? `传输 (${ctxTargets.length} 项)` : "传输"}
            </button>
          )}
          {ctxTargets.length === 1 && !ctxTargets[0].isDir && (
            <button
              className="ctx-item"
              onClick={() => {
                const { side } = ctxMenu;
                const entry = ctxTargets[0];
                setCtxMenu(null);
                handleEditInNotepad(side, entry);
              }}
            >
              <FileText size={13} />
              记事本编辑
            </button>
          )}
          {ctxTargets.length > 0 &&
            (ctxMenu.side === "local" ? leftKind : rightKind) === "local" &&
            (() => {
            const allHidden = ctxTargets.every((e) => normalizeLocalKey(e.path) in localHiddenMap);
            return (
              <button
                className="ctx-item"
                onClick={() => {
                  const paths = ctxTargets.map((e) => e.path);
                  setCtxMenu(null);
                  setLocalHiddenBatch(paths, !allHidden);
                }}
              >
                {allHidden ? (
                  <>
                    <Eye size={13} />
                    {ctxTargets.length > 1 ? `取消排除 (${ctxTargets.length} 项)` : "取消排除"}
                  </>
                ) : (
                  <>
                    <EyeOff size={13} />
                    {ctxTargets.length > 1
                      ? `排除选中项 (${ctxTargets.length} 项)`
                      : ctxTargets[0].isDir
                        ? "排除此文件夹"
                        : "排除此文件"}
                  </>
                )}
              </button>
            );
          })()}
          {ctxTargets.length > 0 && <div className="ctx-sep" />}
          {ctxTargets.length === 1 && (
            <>
              <button
                className="ctx-item"
                onClick={() => {
                  const { side } = ctxMenu;
                  const entry = ctxTargets[0];
                  setCtxMenu(null);
                  handleRename(side, entry);
                }}
              >
                <Pencil size={13} />
                重命名
              </button>
              <div className="ctx-sep" />
            </>
          )}
          <button
            className="ctx-item"
            onClick={() => {
              const { side } = ctxMenu;
              setCtxMenu(null);
              handleMkdir(side);
            }}
          >
            <FolderPlus size={13} />
            新建文件夹
          </button>
          <button
            className="ctx-item"
            onClick={() => {
              const { side } = ctxMenu;
              setCtxMenu(null);
              if (side === "local") loadLocal(localPath);
              else loadRemote(remotePath);
            }}
          >
            <RefreshCw size={13} />
            刷新
          </button>
          {(ctxMenu.side === "local" ? leftKind : rightKind) === "local" && (
            <>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  const base = ctxMenu.side === "local" ? localPath : remotePath;
                  const target = ctxMenu.entry ? ctxMenu.entry.path : base;
                  const select = Boolean(ctxMenu.entry && !ctxMenu.entry.isDir);
                  const setErr = ctxMenu.side === "local" ? setLocalError : setRemoteError;
                  setCtxMenu(null);
                  if (target) {
                    api.openInExplorer(target, select).catch((e) => setErr(String(e)));
                  }
                }}
              >
                <FolderOpen size={13} />
                在资源管理器中打开
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  setCtxMenu(null);
                  setHiddenManagerOpen(true);
                }}
              >
                <Eye size={13} />
                管理排除文件 ({hiddenEntriesList.length})
              </button>
            </>
          )}
          {ctxTargets.length > 0 && (
            <>
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  const { side } = ctxMenu;
                  const targets = [...ctxTargets];
                  setCtxMenu(null);
                  handleDeleteMany(side, targets);
                }}
              >
                <Trash2 size={13} />
                {ctxTargets.length > 1 ? `删除 (${ctxTargets.length} 项)` : "删除"}
              </button>
            </>
          )}
        </div>
      )}

      {hiddenManagerOpen && (
        <div className="modal-backdrop" onClick={() => setHiddenManagerOpen(false)}>
          <div className="modal" style={{ width: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>本地排除文件 ({hiddenEntriesList.length})</span>
              <button className="icon-btn" onClick={() => setHiddenManagerOpen(false)} title="关闭">
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              {hiddenEntriesList.length === 0 ? (
                <div className="hidden-mgr-empty">
                  暂无排除的文件或文件夹。在左侧本地列表右键即可排除。
                </div>
              ) : (
                <div className="hidden-mgr-list">
                  {hiddenEntriesList.map(([key, fullPath]) => (
                    <div key={key} className="hidden-mgr-item">
                      <div className="hidden-mgr-info">
                        <div className="hidden-mgr-name">{getBaseName(fullPath)}</div>
                        <div className="hidden-mgr-path" title={fullPath}>
                          {fullPath}
                        </div>
                      </div>
                      <button
                        className="btn"
                        onClick={() => toggleLocalHiddenPath(fullPath)}
                      >
                        恢复
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="modal-footer">
              {hiddenEntriesList.length > 0 && (
                <button className="btn" onClick={clearLocalHiddenPaths}>
                  全部恢复
                </button>
              )}
              <button className="btn btn-primary" onClick={() => setHiddenManagerOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {promptModal && (
        <div className="modal-backdrop">
          <div className="modal" style={{ width: 420 }}>
            <div className="modal-header">
              <span>{promptModal.title}</span>
            </div>
            <div className="modal-body">
              <input
                value={promptModal.value}
                onChange={(e) => setPromptModal({ ...promptModal, value: e.target.value })}
                onKeyDown={async (e) => {
                  if (e.key === "Escape") {
                    setPromptModal(null);
                  } else if (e.key === "Enter") {
                    const current = promptModal;
                    setPromptModal(null);
                    await current.onConfirm(current.value);
                  }
                }}
                autoFocus
              />
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setPromptModal(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  const current = promptModal;
                  setPromptModal(null);
                  await current.onConfirm(current.value);
                }}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
