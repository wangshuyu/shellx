export type Protocol = "ssh" | "ftp" | "jumpserver";
export type TabMode = "shell" | "sftp";
export type ConnStatus = "connecting" | "connected" | "disconnected";

export interface SessionConfig {
  id: string;
  name: string;
  group: string;
  protocol: Protocol;
  jumpDirect?: boolean;
  jump?: { autoLogin: boolean; autoSync: boolean; graphical: boolean; sshPort?: number };
  defaultMode: TabMode;
  host: string;
  port: number;
  username: string;
  authType: "password" | "key";
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  startDirectory?: string;
  startDirectoryLocal?: string;
}

export interface ShellSplitPane {
  session: SessionConfig;
  paneId: string;
  stacked: boolean;
  ratio: number;
  status: ConnStatus;
  error?: string;
  connectSeq: number;
}

export interface OpenTab {
  tabId: string;
  slotKey?: string;
  jumpAssetKey?: string;
  preparing?: AbortController;
  session: SessionConfig;
  mode: TabMode;
  status: ConnStatus;
  error?: string;
  sftpActivated: boolean;
  connectSeq: number;
  split?: ShellSplitPane;
  splitView?: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: number;
  permissions: string;
}

export interface DirListing {
  path: string;
  entries: FileEntry[];
}

export interface TransferProgress {
  transferId: string;
  tabId: string;
  direction: "upload" | "download";
  fileName: string;
  transferred: number;
  total: number;
  done: boolean;
  error?: string;
}

export interface AppSettings {
  logEnabled: boolean;
  logRetentionDays: number;
  autoCheckUpdate: boolean;
  updateCheckIntervalDays: number;
  updateUrl: string;
  lastUpdateCheck: number;
  transferConcurrency: number;
  transferExcludeRules: string;
  globalExcludeRules: string;
  localHiddenPaths: Record<string, string>;
  remoteHiddenPaths: Record<string, string[]>;
  showHidden: boolean;
  sftpSplitRatio: number;
  transferPanelHeight: number;
  sidebarWidth: number;
  collapsedGroups: string[];
  favorites: string[];
  favoriteAssetNames?: Record<string, string>;
  showManagerOnStartup: boolean;
  customGroups: string[];
  backupDirty: boolean;
  groupsUpdatedAt?: number;
  terminalTheme: string;
  terminalFontSize: number;
  terminalScrollback: number;
  terminalLineHeight: number;
  terminalCursorStyle: "block" | "underline" | "bar";
  terminalCopyOnSelect: boolean;
  terminalRightClickPaste: boolean;
  lockOnWindows: boolean;
  lockOnHide: boolean;
  idleLockMinutes: number;
}

export interface LogInfo {
  logDir: string;
  fileCount: number;
  totalBytes: number;
  recentLines: string;
}

export interface MasterPasswordStatus {
  enabled: boolean;
  unlocked: boolean;
  backupReady: boolean;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  canInstall: boolean;
  downloadUrl?: string;
  releaseNotes?: string;
  checkedAt: number;
}

export interface GitHubStatus {
  loggedIn: boolean;
  login?: string;
  name?: string;
  avatarUrl?: string;
  gistId?: string;
  lastBackupAt?: number;
}

export interface DeviceCodeInfo {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

export interface DevicePollResult {
  status: "pending" | "authorized";
  slowDown: boolean;
  account?: GitHubStatus;
}

export interface GitHubBackupCheck {
  gistId: string | null;
  cloudAt: number | null;
  localAt: number | null;
  localEmpty: boolean;
  identical: boolean;
  legacyPlain?: boolean;
}

export interface GitHubBackupResult {
  account: GitHubStatus;
  sessionCount: number;
  favoriteCount: number;
}

export type QuickCommand = { name: string; group: string; text: string; scope: string };

export interface XshellFileEntry {
  relativePath: string;
  dataBase64: string;
}

export interface XshellScanResult {
  roots: string[];
  files: XshellFileEntry[];
}

export interface GitHubRestoreResult {
  favorites: string[];
  favoriteAssetNames: Record<string, string>;
  keptLocalFavorites: boolean;
  account: GitHubStatus;
  commands?: QuickCommand[] | null;
  sessions: SessionConfig[];
  customGroups: string[];
  updatedAt: number;
}
