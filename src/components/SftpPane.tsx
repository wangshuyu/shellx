import { DirectoryCache } from "../directoryCache";
import type { TransferGroup } from "../transferQueue";
import type { QueueActions } from "../transfers/useTransferProgress";
import { TransferQueuePanel } from "../transfers/TransferQueuePanel";
import { trackTransfer } from "../activeTransfers";
import { fileApi } from "../api";
import { DirectorySearch, changePermissions } from "./FileTools";
import { planTransfer } from "./transfers";
import { diagnostic, errorSummary, tabRef } from "../diagnostics";
import { runJobs } from "../transferJobs";
import { promptForm } from "./Prompt";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeftRight,
  ChevronDown,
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
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { formatSize, alignFileRows, rowIndex, selectedRows, sortEntries, type SortKey, type SortDir, type SortState } from "../fileRows";
import { api } from "../api";
import { FileDiffDialog, type DiffSource } from "./FileDiffDialog";
import { compareDirectories, ComparisonCache, transferScope, type Comparison, type Difference } from "../compareDirectories";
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

const compiledPatterns = new WeakMap<string[], RegExp[]>();
function matchesExcludePattern(name: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  let rules = compiledPatterns.get(patterns);
  if (!rules) {
    rules = patterns.map((pat) => {
      const escaped = pat.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
    });
    compiledPatterns.set(patterns, rules);
  }
  const target = name.toLowerCase();
  return rules.some(rule => rule.test(target));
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

const SFTP_ROW_HEIGHT = 32;
const SFTP_OVERSCAN = 12;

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
  const [localError, setLocalError] = useState<string | null>(null);
  const [loadingLocal, setLoadingLocal] = useState(false);

  const [remotePath, setRemotePath] = useState("");
  const [remoteInput, setRemoteInput] = useState("");
  const [remoteEntries, setRemoteEntries] = useState<FileEntry[]>([]);
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(() => new Set());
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
  const [marquee, setMarquee] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const queue = useRef<QueueActions>(null);
  const removedFiles = useRef(new Set<string>());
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
  const [alignByName, setAlignByName] = useState(false);
  const [diffSources, setDiffSources] = useState<[DiffSource, DiffSource] | null>(null);
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const syncing = useRef(false);
  const syncRevision = useRef(0);
  const [showHidden, setShowHidden] = useState<boolean>(true);
  const [localHiddenMap, setLocalHiddenMap] = useState<Record<string, string>>({});
  const [remoteHiddenPaths, setRemoteHiddenPaths] = useState<AppSettings["remoteHiddenPaths"]>({});
  const remoteHidden = useMemo(
    () => new Set(remoteHiddenPaths[session.id]),
    [remoteHiddenPaths, session.id],
  );
  const [showManualHidden, setShowManualHidden] = useState(false);

  const [transferConcurrency, setTransferConcurrency] = useState<number>(3);
  const [excludeRulesText, setExcludeRulesText] = useState<string>("");
  const [globalExcludeRulesText, setGlobalExcludeRulesText] = useState<string>("");

  useEffect(() => {
    const applySettings = (cfg: AppSettings) => {
      setSplitRatio(cfg.sftpSplitRatio);
      setTransferHeight(cfg.transferPanelHeight);
      setShowHidden(cfg.showHidden);
      const remote = cfg.remoteHiddenPaths ?? {};
      setRemoteHiddenPaths(previous =>
        JSON.stringify(previous) === JSON.stringify(remote) ? previous : remote
      );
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

  const [searchRoot, setSearchRoot] = useState<{ kind: "local" | "remote"; path: string }>();
  const contextKind = ctxMenu?.side === "local" ? leftKind : rightKind;
  const hiddenCount = Object.keys(localHiddenMap).length + remoteHidden.size;
  const isExcluded = useCallback((kind: "local" | "remote", path: string) =>
    kind === "local" ? normalizeLocalKey(path) in localHiddenMap : remoteHidden.has(path),
  [localHiddenMap, remoteHidden]);

  const toggleShowHidden = () => {
    setShowHidden((prev) => {
      const next = !prev;
      persistSettingsPatch({ showHidden: next });
      return next;
    });
  };

  const setHiddenBatch = (kind: "local" | "remote", paths: string[], hide: boolean) => {
    if (kind === "remote") {
      const updated = new Set(remoteHidden);
      for (const path of paths) {
        if (hide) updated.add(path);
        else updated.delete(path);
      }
      const next = { ...remoteHiddenPaths };
      if (updated.size) next[session.id] = [...updated];
      else delete next[session.id];
      setRemoteHiddenPaths(next);
      persistSettingsPatch({ remoteHiddenPaths: next });
      return;
    }
    const next = { ...localHiddenMap };
    for (const path of paths) {
      const key = normalizeLocalKey(path);
      if (hide) next[key] = path;
      else delete next[key];
    }
    setLocalHiddenMap(next);
    persistSettingsPatch({ localHiddenPaths: next });
  };

  const includeEntry = useCallback((entry: FileEntry, side: "left" | "right") => {
    if (!showHidden && isHiddenEntry(entry.name)) return false;
    if (showManualHidden) return true;
    const kind = side === "left" ? leftKind : rightKind;
    if (isExcluded(kind, entry.path)) return false;
    return !matchesExcludePattern(entry.name, globalExcludePatterns);
  }, [leftKind, rightKind, showHidden, showManualHidden, isExcluded, globalExcludePatterns]);

  const [comparison, setComparison] = useState<Comparison | null>(null);
  const differences = compare ? comparison?.differences : null;
  const [leftSort, setLeftSort] = useState<SortState>({ key: "name", dir: "asc" });
  const [rightSort, setRightSort] = useState<SortState>({ key: "name", dir: "asc" });
  const [sortSide, setSortSide] = useState<"local" | "remote">("local");
  const changeSort = (side: "local" | "remote", key: SortKey) => {
    setSortSide(side);
    if (alignByName) {
      const next = toggleSort(side === "local" ? leftSort : rightSort, key);
      setLeftSort(next);
      setRightSort(next);
    } else if (side === "local") {
      setLeftSort((prev) => toggleSort(prev, key));
    } else {
      setRightSort((prev) => toggleSort(prev, key));
    }
  };

  const orderedRows = useMemo(() => {
    const left = localEntries.filter((entry) => includeEntry(entry, "left"));
    const right = remoteEntries.filter((entry) => includeEntry(entry, "right"));
    const exists = (entry: FileEntry | undefined): entry is FileEntry => !!entry;

    if (alignByName) {
      const aligned = alignFileRows(left, right, sortSide === "local" ? leftSort : rightSort, sortSide);
      const pairs = aligned;
      const leftRows = pairs.map((pair) => pair.left);
      const rightRows = pairs.map((pair) => pair.right);
      // Selection and transfers must only see real files in display order.
      return { leftRows, rightRows, sortedLocal: leftRows.filter(exists), sortedRemote: rightRows.filter(exists) };
    }

    const leftList = sortEntries(left, leftSort);
    const rightList = sortEntries(right, rightSort);
    return { leftRows: leftList, rightRows: rightList, sortedLocal: leftList, sortedRemote: rightList };
  }, [localEntries, remoteEntries, includeEntry, alignByName, leftSort, rightSort, sortSide]);
  const filterDifferences = onlyDifferences && differences;
  const { leftRows, rightRows, sortedLocal, sortedRemote } = useMemo(() => {
    if (!filterDifferences) return orderedRows;
    const { leftRows, rightRows } = orderedRows;
    const keep = (entry: FileEntry | undefined, other: FileEntry | undefined) =>
      filterDifferences.has((entry ?? other)!.name);
    const left = leftRows.filter((file, i) => keep(file, rightRows[i]));
    const right = rightRows.filter((file, i) => keep(file, leftRows[i]));
    const real = (file: FileEntry | undefined): file is FileEntry => !!file;
    return { leftRows: left, rightRows: right, sortedLocal: left.filter(real), sortedRemote: right.filter(real) };
  }, [orderedRows, filterDifferences]);

  const leftTotal = leftRows.length;
  const rightTotal = rightRows.length;
  const [leftRange, setLeftRange] = useState({ start: 0, end: 80 });
  const [rightRange, setRightRange] = useState({ start: 0, end: 80 });

  useEffect(() => {
    if (!visible) return;
    const left = localWrapRef.current;
    const right = remoteWrapRef.current;
    if (!left || !right) return;

    const calc = (scrollTop: number, clientHeight: number, total: number) => {
      const start = Math.max(0, Math.floor(scrollTop / SFTP_ROW_HEIGHT) - SFTP_OVERSCAN);
      const visible = Math.ceil((clientHeight || 600) / SFTP_ROW_HEIGHT) + SFTP_OVERSCAN * 2;
      return { start, end: Math.min(total, start + visible) };
    };
    const updateLeft = () => {
      const next = calc(left.scrollTop, left.clientHeight, leftTotal);
      setLeftRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };
    const updateRight = () => {
      const next = calc(right.scrollTop, right.clientHeight, rightTotal);
      setRightRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };

    const onLeftScroll = () => {
      if (alignByName && right.scrollTop !== left.scrollTop) right.scrollTop = left.scrollTop;
      updateLeft();
      if (alignByName) updateRight();
    };
    const onRightScroll = () => {
      if (alignByName && left.scrollTop !== right.scrollTop) left.scrollTop = right.scrollTop;
      updateRight();
      if (alignByName) updateLeft();
    };

    if (alignByName && right.scrollTop !== left.scrollTop) right.scrollTop = left.scrollTop;
    updateLeft();
    updateRight();
    left.addEventListener("scroll", onLeftScroll, { passive: true });
    right.addEventListener("scroll", onRightScroll, { passive: true });

    const ro = new ResizeObserver(() => {
      updateLeft();
      updateRight();
    });
    ro.observe(left);
    ro.observe(right);
    return () => {
      left.removeEventListener("scroll", onLeftScroll);
      right.removeEventListener("scroll", onRightScroll);
      ro.disconnect();
    };
  }, [visible, alignByName, leftTotal, rightTotal]);

  const leftStart = Math.min(leftRange.start, leftTotal);
  const leftEnd = Math.min(leftRange.end, leftTotal);
  const leftTopSpacer = leftStart * SFTP_ROW_HEIGHT;
  const leftBottomSpacer = Math.max(0, leftTotal - leftEnd) * SFTP_ROW_HEIGHT;

  const rightStart = Math.min(rightRange.start, rightTotal);
  const rightEnd = Math.min(rightRange.end, rightTotal);
  const rightTopSpacer = rightStart * SFTP_ROW_HEIGHT;
  const rightBottomSpacer = Math.max(0, rightTotal - rightEnd) * SFTP_ROW_HEIGHT;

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
      if (kind === "local") return api.localList(target, background);
      return isFtp ? api.ftpList(tabId, target, background) : api.sftpList(tabId, target, background);
    },
    [tabId, isFtp],
  );

  const directoryCache = useMemo(() => new DirectoryCache(), [tabId, connectSeq, status]);
  useEffect(() => {
    if (visible) return;
    const timer = window.setTimeout(() => directoryCache.clear(), 5000);
    return () => clearTimeout(timer);
  }, [visible, directoryCache]);
  const requests = useRef({ Local: 0, Remote: 0 });
  const refreshQueue = useRef({ Local: Promise.resolve(), Remote: Promise.resolve() });
  useEffect(() => {
    setLoadingLocal(false);
    setLoadingRemote(false);
    // Invalidate previous connection's reads on reconnect and tab close.
    return () => { syncRevision.current++; syncing.current = false; };
  }, [tabId, connectSeq]);
  const browse = useCallback((kind: "local" | "remote", path: string, reuse = true) => {
    const load = () => listDirectory(kind, path);
    if (!path || (kind === "remote" && isFtp)) {
      return load();
    }
    return directoryCache.read(kind + ":" + path, load, reuse);
  }, [directoryCache, listDirectory, isFtp]);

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
    const started = performance.now();
    void compareDirectories(
      localEntries, remoteEntries, includeEntry,
      (side, path) => listDirectory(side === "left" ? leftKind : rightKind, path, true),
      (side, entry) => {
        const kind = side === "left" ? leftKind : rightKind;
        return api.readComparisonFile(tabId, kind === "local" ? "local" : isFtp ? "ftp" : "sftp", entry.path, entry.size);
      },
      controller.signal, result => {
        setComparison(result);
        if (!result.running && !controller.signal.aborted) {
          diagnostic("COMPARE", `done${tabRef(tabId)} differences=${result.count} checked=${result.checkedNow} dirs=${result.listedNow} reused=${result.reused} errors=${result.errors.size} ms=${Math.round(performance.now() - started)}`, result.errors.size > 0);
        }
      }, comparisonCache, scanConcurrency, currentDirectory,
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
    async (target: string, silent = false, kindOverride?: "local" | "remote", reuse = false) => {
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
            setLocalError(error ? `连接已断开：${error}` : "连接已断开，请右键标签页选择「重连」");
          }
          return;
        }
      }
      if (!silent) {
        setLocalError(null);
        setLoadingLocal(true);
      }
      const request = ++requests.current.Local;
      const current = () => revision === syncRevision.current && request === requests.current.Local;
      try {
        const res = await browse(kind, target, reuse);
        if (current()) applyLocal(res, silent);
      } catch (e) {
        if (!current()) return;
        if (kind === "local" && target && (!localPathRef.current || kindOverride)) {
          try {
            const fallback = await api.localList("");
            if (!current()) return;
            applyLocal(fallback, silent);
            setLocalError(`初始本地目录不存在，已回退到主目录`);
            return;
          } catch {
            // ignore
          }
        }
        if (current() && !silent) setLocalError(String(e));
      } finally {
        if (current()) setLoadingLocal(false);
      }
    },
    [browse, applyLocal, status, isFtp, error],
  );

  const loadRemote = useCallback(
    async (target: string, silent = false, kindOverride?: "local" | "remote", reuse = false) => {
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
            setRemoteError(error ? `连接已断开：${error}` : "连接已断开，请右键标签页选择「重连」");
          }
          return;
        }
      }
      if (!silent) {
        setRemoteError(null);
        setLoadingRemote(true);
      }
      const request = ++requests.current.Remote;
      const current = () => revision === syncRevision.current && request === requests.current.Remote;
      try {
        const res = await browse(kind, target, reuse);
        if (current()) applyRemote(res, silent);
      } catch (e) {
        if (!current()) return;
        if (kind === "local" && target && (!remotePathRef.current || kindOverride)) {
          try {
            const fallback = await api.localList("");
            if (!current()) return;
            applyRemote(fallback, silent);
            setRemoteError(`初始本地目录不存在，已回退到主目录`);
            return;
          } catch {
            // ignore
          }
        }
        if (current() && !silent) setRemoteError(String(e));
      } finally {
        if (current()) setLoadingRemote(false);
      }
    },
    [browse, applyRemote, status, isFtp, error],
  );

  const refreshComparison = useCallback(() => {
    directoryCache.invalidate(leftKindRef.current + ":" + localPathRef.current);
    directoryCache.invalidate(rightKindRef.current + ":" + remotePathRef.current);
    comparisonCache.invalidate(...[localPathRef.current, remotePathRef.current].filter(Boolean));
    if (localPathRef.current) void loadLocal(localPathRef.current);
    if (remotePathRef.current) void loadRemote(remotePathRef.current);
  }, [comparisonCache, directoryCache, loadLocal, loadRemote]);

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

  const listedConnection = useRef(connectSeq);
  useEffect(() => {
    if (!activated) return;
    if (status === "connected") {
      const reconnected = listedConnection.current !== connectSeq;
      listedConnection.current = connectSeq;
      setRemoteError(null);
      if (reconnected && leftKindRef.current === "remote" && localPathRef.current) {
        void loadLocal(localPathRef.current);
      }
      if (!remotePath) {
        void loadRemote(session.startDirectory ?? "");
      } else if (reconnected && rightKindRef.current === "remote") {
        void loadRemote(remotePath);
      }
    } else if (status === "disconnected" && error) {
      setRemoteError(`连接失败：${error}`);
    }
  }, [activated, status, error, connectSeq, remotePath, loadLocal, loadRemote, session.startDirectory]);

  const editorSaved = useCallback(() => {
    directoryCache.clear();
    comparisonCache.clear();
  }, [directoryCache, comparisonCache]);

  const batchId = useRef<string | undefined>(undefined);
  const task = useRef<"idle" | "run" | "pause" | "cancel">("idle");
  const [activity, setActivity] = useState("");
  const [retry, setRetry] = useState<{ reason: string; run: () => void } | null>(null);
  useEffect(() => setRetry(null), [leftKind, rightKind, localPath, remotePath]);
  const pauseGate = useRef<{ wait: Promise<void>; resume: () => void } | undefined>(undefined);
  const control = async (action: "run" | "cancel" | "pause") => {
    if (action === "pause" && !pauseGate.current) {
      let resume!: () => void;
      const wait = new Promise<void>(resolve => { resume = resolve; });
      pauseGate.current = { wait, resume };
    } else if (action !== "pause") {
      pauseGate.current?.resume();
      pauseGate.current = undefined;
    }
    task.current = action;
    setActivity({ pause: "已暂停", run: "传输中", cancel: "停止中…" }[action]);
    await fileApi(batchId.current).transferControl(tabId, action);
  };
  useEffect(
    () => () => {
      if (task.current !== "idle") void control("cancel");
    },
    [tabId],
  );

  const transferBetween = async (
    fromSide: "local" | "remote",
    entries: FileEntry[],
    replaceTarget?: FileEntry,
    sync = false,
    retryOnly?: Set<string>,
  ) => {
    if (task.current !== "idle") {
      if (replaceTarget) throw Error("请等待当前传输结束");
      return;
    }
    const forward = fromSide === "local";
    const from = forward ? leftKind : rightKind;
    const to = forward ? rightKind : leftKind;
    const base = forward ? remotePath : localPath;
    if (!base || !entries.length) return;
    const setErr = forward ? setRemoteError : setLocalError;
    const check = async () => {
      while (pauseGate.current) await pauseGate.current.wait;
      if (task.current === "cancel") throw Error("已取消传输");
    };
    removedFiles.current = new Set();
    const included = (entry: FileEntry, kind: "local" | "remote") =>
      !matchesExcludePattern(entry.name, excludePatterns) &&
      (!sync || ((showHidden || !isHiddenEntry(entry.name)) &&
        !isExcluded(kind, entry.path) && !matchesExcludePattern(entry.name, globalExcludePatterns)));
    const writes = transferScope(base, to === "local");
    const batch = crypto.randomUUID();
    const files = fileApi(batch, tabId);
    const options = {
      batch,
      stat: (path: string) => files.transferStat(tabId, path, to === "local", isFtp),
      onWrite: writes.record,
      concurrency: scanConcurrency,
      comparison: compare ? { cache: comparisonCache, forward } : undefined,
      removed: removedFiles.current,
      onDone: (id: string, error?: string) => queue.current?.complete(id, error),
      tab: tabId,
      ftp: isFtp,
      from,
      to,
      base,
      sync,
      retryOnly,
      replace: replaceTarget,
      list: (kind: "local" | "remote", path: string) => kind === "local" ? files.localList(path, true)
        : isFtp ? files.ftpList(tabId, path, true) : files.sftpList(tabId, path, true),
      check,
      include: (entry: FileEntry) => included(entry, from),
      includeTarget: (entry: FileEntry) => included(entry, to),
    };
    let group = "";
    let failure = "";
    let fileErrors = false;
    const started = performance.now();
    const trace = `batch=${crypto.randomUUID().slice(0, 8)}${tabRef(tabId)}`;
    let outcome = "empty_or_cancelled";
    diagnostic("TRANSFER", `${trace} start from=${from} to=${to} mode=${sync ? "diff" : "normal"} selected=${entries.length} retry=${retryOnly?.size ?? 0}`);
    setRetry(null);
    setErr(null);
    const finish = trackTransfer(tabId,
      async () => { if (task.current !== "idle") await control("cancel"); },
      async () => { if (task.current === "pause") await control("run"); });
    if (!finish) {
      setErr("正在等待退出或更新，暂时不能开始新传输");
      return;
    }
    batchId.current = batch;
    try {
      await control("run");
      if (sync) setActivity("正在比较差异…");
      const jobs = await planTransfer(entries, options, forward ? "左 → 右" : "右 → 左");
      if (!jobs.length) return;
      diagnostic("TRANSFER", `${trace} planned=${jobs.length} bytes=${jobs.reduce((n, j) => n + (j.src.isDir ? 0 : j.src.size), 0)} concurrency=${transferConcurrency}`);
      await check();
      setActivity("传输中");
      group = crypto.randomUUID();
      const direction = from === "local" ? "upload" : "download";
      const batch: TransferGroup = {
        id: group,
        name: entries.length > 1 ? "批量传输" : entries[0].name,
        isDir: jobs.length > 1 || entries[0].isDir,
        direction,
        done: false,
        children: jobs.map(({ id, src }) => ({
          transferId: id, tabId, direction, fileName: src.name, source: src.path,
          transferred: 0, total: src.size, done: false, waiting: true,
        })),
      };
      queue.current?.begin(batch);
      const failed = await runJobs(jobs, options, transferConcurrency);
      outcome = `finished failures=${failed.size} removed=${removedFiles.current.size}`;
      await check();
      if (failed.size) {
        fileErrors = true;
        retryOnly = new Set(failed.keys());
        const [file, reason] = [...failed][0];
        throw Error(failed.size + " 项失败，" + file + " · " + reason);
      }
    } catch (e) {
      failure = String(e);
      const phase = outcome.startsWith("finished") ? outcome : group ? "execution" : "planning";
      outcome = `${phase} failed reason=${errorSummary(e instanceof Error ? e : failure)}`;
      if (replaceTarget) throw e;
      if (!failure.includes("已取消")) {
        setErr(failure);
        setRetry({
          reason: failure,
          run: () => void transferBetween(fromSide, entries, undefined, sync, retryOnly),
        });
      }
    } finally {
      diagnostic("TRANSFER", `${trace} ${outcome} ms=${Math.round(performance.now() - started)}`, !!failure && !failure.includes("已取消"));
      if (group) queue.current?.finish(group, fileErrors ? undefined : failure || undefined);
      setActivity("");
      await fileApi(batchId.current).transferControl(tabId, "reset").catch(() => {});
      batchId.current = undefined;
      finish(!failure && outcome.startsWith("finished"));
      pauseGate.current?.resume();
      pauseGate.current = undefined;
      task.current = "idle";
      if (writes.changed) {
        const prefix = to + ":";
        directoryCache.invalidateWhere(key => key.startsWith(prefix) && writes.affects(key.slice(prefix.length)));
        comparisonCache.invalidateTransfer(forward ? "right" : "left", writes.affects);
        const side = forward ? "Remote" : "Local";
        const request = requests.current[side];
        const revision = syncRevision.current;
        const atDestination = () => !syncing.current && syncRevision.current === revision &&
          requests.current[side] === request &&
          (forward ? remotePathRef : localPathRef).current === base &&
          (forward ? rightKindRef : leftKindRef).current === to;
        const refresh = async () => {
          if (!atDestination()) return;
          const start = performance.now();
          try {
            const fresh = await listDirectory(to, base, true);
            if (atDestination()) {
              const setEntries = forward ? setRemoteEntries : setLocalEntries;
              setEntries(previous => writes.merge(previous, fresh.entries));
            }
          } catch (e) {
            if (atDestination()) setErr(`刷新传输结果失败：${String(e)}`);
          } finally {
            if (replaceTarget) diagnostic("TRANSFER", `${trace} refresh ms=${Math.round(performance.now() - start)}`);
          }
        };
        // Merge successive writes in order even if a previous listing is slow.
        const pending = refreshQueue.current[side].then(refresh);
        refreshQueue.current[side] = pending;
        if (!replaceTarget) await pending;
      }
    }
  };
  const removeFile = async (group: TransferGroup, file: TransferProgress) => {
    if (!file.done) {
      removedFiles.current.add(file.transferId);
      const last = group.children.every((c) => c.done || removedFiles.current.has(c.transferId));
      try {
        if (last) await control("cancel");
        else await fileApi(batchId.current).transferControl(tabId, "remove", file.transferId);
      } catch (err) {
        removedFiles.current.delete(file.transferId);
        throw err;
      }
    }
  };
  const handleUploadMany = (entries: FileEntry[]) => transferBetween("local", entries);
  const diffDisabled = !!activity || comparisonOffline || !localPath || !remotePath || loadingLocal || loadingRemote;
  const transferDifferences = (side: "local" | "remote", entries: FileEntry[]) =>
    transferBetween(side, entries, undefined, true);
  const handleDownloadMany = (entries: FileEntry[]) => transferBetween("remote", entries);
  const findPair = (side: "local" | "remote", entry: FileEntry): [DiffSource, DiffSource] | undefined => {
    if (entry.isDir) return;
    const opposite = side === "local" ? remoteEntries : localEntries;
    const peer = opposite.find(other => !other.isDir && other.name === entry.name);
    if (!peer) return;
    const remoteProtocol = isFtp ? "ftp" : "sftp";
    return [
      { entry: side === "local" ? entry : peer, protocol: leftKind === "local" ? "local" : remoteProtocol },
      { entry: side === "remote" ? entry : peer, protocol: rightKind === "local" ? "local" : remoteProtocol },
    ];
  };

  const openEntry = (side: "local" | "remote", entry: FileEntry) => {
    if (entry.isDir) return enterDir(side, entry);
    const pair = findPair(side, entry);
    const setErr = side === "local" ? setLocalError : setRemoteError;
    if (!pair) return setErr("另一侧没有同名文件，无法对比。如需传输，请右键选择传输。");
    setErr(null);
    setDiffSources(pair);
  };

  const entryTitle = (entry: FileEntry) =>
    entry.isDir ? "双击进入目录" : "双击对比两侧同名文件，右键可传输";

  const navigatePair = async (left: string, right: string, parents: SyncParent[]) => {
    if (syncing.current || loadingLocal || loadingRemote) return;
    syncing.current = true;
    // Ignore pending background refreshes of the previous directories.
    const revision = ++syncRevision.current;
    setLoadingLocal(true);
    setLoadingRemote(true);
    setLocalError(null);
    setRemoteError(null);
    try {
      const [a, b] = await Promise.allSettled([
        browse(leftKind, left),
        browse(rightKind, right),
      ]);
      if (revision !== syncRevision.current) return;
      if (a.status === "rejected") setLocalError(String(a.reason));
      if (b.status === "rejected") setRemoteError(String(b.reason));
      if (a.status === "fulfilled" && b.status === "fulfilled") {
        applyLocal(a.value);
        applyRemote(b.value);
        setSyncParents(parents);
      }
    } finally {
      if (revision === syncRevision.current) {
        syncing.current = false;
        setLoadingLocal(false);
        setLoadingRemote(false);
      }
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
    await load(target, false, undefined, target !== (side === "local" ? localPath : remotePath));
  };

  const navigateParent = (side: "local" | "remote") => {
    if (syncParents?.length) {
      const { left, right } = syncParents[syncParents.length - 1];
      if (syncing.current || loadingLocal || loadingRemote) return;
      const parents = syncParents.slice(0, -1);
      const cached = compare && !comparisonOffline && comparisonCache.takeParent(left, right);
      if (!cached) return navigatePair(left, right, parents);
      syncRevision.current++;
      setLocalError(null);
      setRemoteError(null);
      applyLocal(cached[0]);
      applyRemote(cached[1]);
      setSyncParents(parents);
      return;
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
    if (compare && !syncing.current && !loadingLocal && !loadingRemote) {
      comparisonCache.rememberParent(
        { path: localPath, entries: localEntries },
        { path: remotePath, entries: remoteEntries },
      );
    }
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
          directoryCache.invalidate(kind + ":" + basePath);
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
          directoryCache.invalidate(kind + ":" + basePath);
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
        directoryCache.clear();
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

  const handleEditInEditor = async (side: "local" | "remote", entry: FileEntry) => {
    if (entry.isDir) return;
    const kind = side === "local" ? leftKind : rightKind;
    try {
      await api.openInEditor(tabId, kind, isFtp ? "ftp" : "ssh", entry.path);
    } catch (e) {
      if (side === "local") setLocalError(String(e));
      else setRemoteError(`打开外部编辑器失败: ${e}`);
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
      const anchorIdx = rowIndex(list, anchorRef.current);
      const targetIdx = rowIndex(list, entry.path);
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
    const baseSelected = side === "local" ? localSelected : remoteSelected;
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

  const saveTransferHeight = (height: number) => {
    setTransferHeight(height);
    persistSettingsPatch({ transferPanelHeight: height });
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

  const selectedLeft = useMemo(() => selectedRows(sortedLocal, localSelected), [sortedLocal, localSelected]);
  const selectedRight = useMemo(() => selectedRows(sortedRemote, remoteSelected), [sortedRemote, remoteSelected]);
  const selected = ctxMenu?.side === "local" ? selectedLeft : selectedRight;
  const ctxTargets = !ctxMenu?.entry ? [] : selected.length ? selected : [ctxMenu.entry];
  const transferState = task.current === "pause" || task.current === "cancel" ? activity : "";
  const contextPair = ctxMenu && ctxTargets.length === 1 ? findPair(ctxMenu.side, ctxTargets[0]) : undefined;

  return (
    <div className="pane-slot" style={{ display: visible ? "flex" : "none" }}>
      <div className="sftp-root">
        <div
          className="sftp-headers"
          style={{ gridTemplateColumns: `minmax(0, ${splitRatio}%) 5px minmax(0, 1fr)` }}
        >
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
            <button className="icon-btn" title="刷新" onClick={() => compare ? refreshComparison() : loadLocal(localPath)}>
              <RefreshCw size={14} />
            </button>
          </div>
          <div
            className={`sftp-splitter ${resizingSplit ? "active" : ""}`}
            onMouseDown={handleSplitterMouseDown}
            onDoubleClick={resetSplitRatio}
            title="拖动调整左右面板宽度，双击恢复 50/50"
          />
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
            <button className="icon-btn" title="刷新" onClick={() => compare ? refreshComparison() : loadRemote(remotePath)}>
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
        <div className="sftp-comparison">
          <button
            type="button"
            className={`sync-pill ${syncBrowse ? "active" : ""}`}
            aria-pressed={syncBrowse}
            disabled={!localPath || !remotePath || loadingLocal || loadingRemote}
            title="以当前两侧目录为起点，同步进入同名子目录或返回上级。越过起点前会询问是否退出同步。"
            onClick={() => {
              setSyncParents(syncBrowse ? null : []);
            }}
          >
            <Link2 size={13} />
            同步浏览
          </button>
          <button
            type="button"
            className={`sync-pill ${alignByName ? "active" : ""}`}
            aria-pressed={alignByName}
            title={
              alignByName
                ? "当前已按文件名称对齐左右列表并同步滚动，点击关闭"
                : "开启后将按文件名称对齐左右列表并同步滚动"
            }
            onClick={() => setAlignByName((v) => !v)}
          >
            <ArrowLeftRight size={13} />
            左右文件名称对齐
          </button>
          <button
            type="button"
            className={`sync-pill ${showHidden ? "active" : ""}`}
            title={showHidden ? "当前已显示隐藏文件（.开头），点击隐藏" : "当前已隐藏 .开头文件，点击显示"}
            onClick={toggleShowHidden}
          >
            {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
            显示隐藏文件
          </button>
          {(hiddenCount > 0 || globalExcludePatterns.length > 0) && (
            <button
              type="button"
              className={`sync-pill ${showManualHidden ? "active" : ""}`}
              title={
                showManualHidden
                  ? "当前已显示排除文件，点击重新隐藏"
                  : "点击在列表中显示排除文件并打标签"
              }
              onClick={() => setShowManualHidden((v) => !v)}
            >
              {showManualHidden ? <Eye size={13} /> : <EyeOff size={13} />}
              {hiddenCount > 0
                ? `排除文件 (${hiddenCount})`
                : "全局排除"}
            </button>
          )}
          <button
            type="button"
            className={`sync-pill ${compare ? "active" : ""}`}
            aria-pressed={compare}
            disabled={!compare && (!localPath || !remotePath || loadingLocal || loadingRemote)}
            title="递归比较目录，同大小文件会读取内容并校验 SHA-256，忽略修改时间"
            onClick={() => {
              setCompare(!compare);
              setOnlyDifferences(false);
            }}
          >
            <Columns2 size={13} />
            差异对比
          </button>
          {compare && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={onlyDifferences}
                  onChange={(e) => setOnlyDifferences(e.target.checked)}
                />
                只显示差异
              </label>
              <span className="toolbar-sep" />
              <strong
                aria-live="polite"
                title={
                  comparison
                    ? `复用 ${comparison.reused} 项 · 扫描 ${comparison.listedNow} 对子目录 · 校验 ${comparison.checkedNow} 对文件`
                    : undefined
                }
              >
                {comparisonOffline
                  ? "等待连接"
                  : !comparison
                    ? "对比中…"
                    : comparison.running
                      ? `对比中… ${comparison.count > 0 ? `(${comparison.count} 项差异)` : ""}`
                      : comparison.count > 0
                        ? `${comparison.count} 项差异`
                        : "无差异"}
              </strong>
            </>
          )}
        </div>
        <div
          ref={panesRef}
          className="sftp-panes"
          style={{ gridTemplateColumns: `minmax(0, ${splitRatio}%) 5px minmax(0, 1fr)` }}
        >
          {/* Left Pane */}
          <section className="sftp-pane">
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
                <table className="sftp-table aligned">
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
                  {leftTopSpacer > 0 && (
                    <tr className="sftp-spacer" aria-hidden="true">
                      <td colSpan={3} style={{ height: leftTopSpacer }} />
                    </tr>
                  )}
                  {leftRows.slice(leftStart, leftEnd).map((entry, offset) => {
                    const index = leftStart + offset;
                    if (!entry) return <tr key={`gap-${index}`} aria-hidden="true"><td colSpan={3} /></tr>;
                    const diff = differences?.get(entry.name);
                    const isManualHidden =
                      isExcluded(leftKind, entry.path);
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
                  {leftBottomSpacer > 0 && (
                    <tr className="sftp-spacer" aria-hidden="true">
                      <td colSpan={3} style={{ height: leftBottomSpacer }} />
                    </tr>
                  )}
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
                <table className="sftp-table aligned">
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
                    <>
                      {rightTopSpacer > 0 && (
                        <tr className="sftp-spacer" aria-hidden="true">
                          <td colSpan={3} style={{ height: rightTopSpacer }} />
                        </tr>
                      )}
                      {rightRows.slice(rightStart, rightEnd).map((entry, offset) => {
                        const index = rightStart + offset;
                        if (!entry) return <tr key={`gap-${index}`} aria-hidden="true"><td colSpan={3} /></tr>;
                        const diff = differences?.get(entry.name);
                        const isManualHidden =
                          isExcluded(rightKind, entry.path);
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
                      })}
                      {rightBottomSpacer > 0 && (
                        <tr className="sftp-spacer" aria-hidden="true">
                          <td colSpan={3} style={{ height: rightBottomSpacer }} />
                        </tr>
                      )}
                    </>
                  )}
                </tbody>
              </table>
              </div>
            </div>
          </section>
        </div>

        <TransferQueuePanel ref={queue} tabId={tabId} visible={visible}
          editorSaved={editorSaved} height={transferHeight} saveHeight={saveTransferHeight}
          transferState={transferState} activity={activity} retryReason={retry?.reason}
          cancelling={task.current === "cancel"} onRemove={removeFile} onError={setRemoteError}>
          {activity ? (
            <>
              <button
                className="transfer-action-btn"
                disabled={task.current === "cancel"}
                onClick={() => control(task.current === "pause" ? "run" : "pause")}
              >
                {task.current === "pause" ? <Play size={12} /> : <Pause size={12} />}
                {task.current === "pause" ? "全部恢复" : "全部暂停"}
              </button>
              <button
                className="transfer-action-btn"
                disabled={task.current === "cancel"}
                onClick={() => control("cancel")}
              >
                <X size={12} />全部停止
              </button>
            </>
          ) : retry ? (
            <>
              <button className="transfer-action-btn" title={retry.reason} onClick={retry.run}>
                <RefreshCw size={12} />重新检查并重试
              </button>
              <button className="icon-btn" title="关闭重试提示" onClick={() => setRetry(null)}>
                <X size={12} />
              </button>
            </>
          ) : (
            <>
              {selectedLeft.length > 0 && (
                <button className="transfer-action-btn" disabled={!remotePath} onClick={() => handleUploadMany(selectedLeft)}>
                  <Play size={12} />开始传输 · 左 → 右 ({selectedLeft.length})
                </button>
              )}
              {selectedRight.length > 0 && (
                <button className="transfer-action-btn" disabled={!localPath} onClick={() => handleDownloadMany(selectedRight)}>
                  <Play size={12} />开始传输 · 右 → 左 ({selectedRight.length})
                </button>
              )}
            </>
          )}
        </TransferQueuePanel>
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

      {searchRoot && visible && <DirectorySearch path={searchRoot.path}
        list={path => listDirectory(searchRoot.kind, path, true)}
        concurrency={searchRoot.kind === "remote" && isFtp ? 1 : transferConcurrency}
        onClose={() => setSearchRoot(undefined)} />}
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
          style={{ left: Math.min(ctxMenu.x, window.innerWidth-210), top: Math.max(4, Math.min(ctxMenu.y, window.innerHeight-420)), maxHeight:"min(410px, 90vh)", overflowY:"auto" }}
          onClick={(e) => e.stopPropagation()}
        >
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
          {ctxTargets.length > 0 && (
            <button className="ctx-item" disabled={diffDisabled} onClick={() => {
              setCtxMenu(null);
              void transferDifferences(ctxMenu.side, ctxTargets);
            }}>
              {ctxMenu.side === "local" ? <Upload size={13} /> : <Download size={13} />}
              {leftKind === rightKind ? "仅传输差异" : contextKind === "local" ? "仅上传差异" : "仅下载差异"}
              {ctxTargets.length > 1 && ` (${ctxTargets.length} 项)`}
            </button>
          )}
          {(!ctxMenu.entry || ctxMenu.entry.isDir) && (
            <button className="ctx-item" onClick={() => {
              const path = ctxMenu.entry?.path ?? (ctxMenu.side === "local" ? localPath : remotePath);
              if (path) setSearchRoot({ kind: contextKind, path });
              setCtxMenu(null);
            }}>
              <Search size={13} />递归搜索与统计…
            </button>
          )}
          {contextPair && (
            <button className="ctx-item" onClick={() => {
              setCtxMenu(null);
              setDiffSources(contextPair);
            }}>
              <Columns2 size={13} />
              文件对比
            </button>
          )}
          {ctxTargets.length === 1 && !ctxTargets[0].isDir && (
            <button
              className="ctx-item" title="使用外部编辑器编辑"
              onClick={() => {
                const { side } = ctxMenu;
                const entry = ctxTargets[0];
                setCtxMenu(null);
                handleEditInEditor(side, entry);
              }}
            >
              <FileText size={13} />
              编辑
            </button>
          )}
          {ctxTargets.length === 1 && (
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
          )}
          {ctxTargets.length > 0 && <div className="ctx-sep" />}
          {ctxTargets.length > 0 && (ctxMenu.side === "local" ? leftKind : rightKind) === "remote" && (
            <>
              <button
                className="ctx-item"
                onClick={async () => {
                  setCtxMenu(null);
                  try {
                    await changePermissions(tabId, isFtp, ctxTargets, listDirectory);
                  } catch (e) {
                    await promptForm("权限修改失败", String(e), []);
                  } finally {
                    directoryCache.invalidate("remote:" + (ctxMenu.side === "local" ? localPath : remotePath));
                    refreshComparison();
                  }
                }}
              >
                <ShieldCheck size={13} />
                修改权限…
              </button>
              {!isFtp && ctxTargets.length === 1 && ctxTargets[0].isDir && (
                <button
                  className="ctx-item"
                  onClick={async () => {
                    setCtxMenu(null);
                    const path = ctxTargets[0].path;
                    if (/[\x00-\x1f]/.test(path)) return;
                    const cmd = "cd -- '" + path.replaceAll("'", "'\\''") + "'";
                    if (await promptForm("发送到当前终端", cmd, ["执行"]))
                      await api.sshWrite(tabId, cmd + "\r");
                  }}
                >
                  终端进入目录
                </button>
              )}
            </>
          )}
          {ctxTargets.length > 0 &&
            (() => {
            const allHidden = ctxTargets.every((e) => isExcluded(contextKind, e.path));
            return (
              <button
                className="ctx-item"
                onClick={() => {
                  const paths = ctxTargets.map((e) => e.path);
                  setCtxMenu(null);
                  setHiddenBatch(contextKind, paths, !allHidden);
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
                      ? `排除${ctxTargets.every(e => e.isDir) ? "文件夹" : "选中项"} (${ctxTargets.length} 项)`
                      : ctxTargets[0].isDir
                        ? "排除文件夹"
                        : "排除此文件"}
                  </>
                )}
              </button>
            );
          })()}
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
              if (compare) refreshComparison();
              else if (side === "local") loadLocal(localPath);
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
