import type { SessionDrop } from "./sessionFolders";
import { invoke } from "./diagnostics.ts";
import { Channel } from "@tauri-apps/api/core";
import type {
  AppSettings,
  DeviceCodeInfo,
  DevicePollResult,
  DirListing,
  GitHubBackupCheck,
  GitHubBackupResult,
  QuickCommand,
  GitHubRestoreResult,
  GitHubStatus,
  LogInfo,
  MasterPasswordStatus,
  SessionConfig,
  UpdateCheckResult,
  XshellScanResult,
} from "./types";

export const api = {
  readComparisonFile: (
    tabId: string,
    protocol: "local" | "sftp" | "ftp",
    path: string,
    expectedSize: number,
    text = false,
  ) => invoke<string>("read_comparison_file", { tabId, protocol, path, expectedSize, text }),
  listSessions: () => invoke<SessionConfig[]>("list_sessions"),
  moveSession: (id: string, target: SessionDrop) =>
    invoke<SessionConfig[]>("move_session", { id, ...target }),
  changeGroup: (oldName: string | null, newName: string | null) =>
    invoke<string[]>("change_group", { oldName, newName }),
  importSessions: (incoming: SessionConfig[]) => invoke<SessionConfig[]>("import_sessions", { incoming }),
  scanXshellFiles: () => invoke<XshellScanResult>("scan_xshell_files"),
  upsertSession: (session: SessionConfig) => invoke<SessionConfig[]>("upsert_session", { session }),
  deleteSession: (id: string) => invoke<SessionConfig[]>("delete_session", { id }),

  masterPasswordStatus: () => invoke<MasterPasswordStatus>("master_password_status"),
  unlockMasterPassword: (password: string) => invoke<void>("unlock_master_password", { password }),
  setMasterPassword: (currentPassword: string | null, newPassword: string) =>
    invoke<void>("set_master_password", { currentPassword, newPassword }),
  removeMasterPassword: (currentPassword: string) =>
    invoke<void>("remove_master_password", { currentPassword }),

  getAppSettings: () => invoke<AppSettings>("get_app_settings"),
  saveAppSettings: (settings: AppSettings) => invoke<AppSettings>("save_app_settings", { settings }),
  patchAppSettings: (patch: Partial<AppSettings>) => invoke<AppSettings>("patch_app_settings", { patch }),
  checkForUpdates: (urlOverride?: string) =>
    invoke<UpdateCheckResult>("check_for_updates", { urlOverride: urlOverride ?? null }),
  installUpdate: (version: string, onProgress: (message: string) => void) => {
    const progress = new Channel<string>();
    progress.onmessage = onProgress;
    return invoke<void>("install_update", { version, progress });
  },
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
  openAppDir: () => invoke<void>("open_app_dir"),

  githubStatus: () => invoke<GitHubStatus>("github_status"),
  githubStartDeviceFlow: () => invoke<DeviceCodeInfo>("github_start_device_flow"),
  githubPollDeviceFlow: (deviceCode: string) =>
    invoke<DevicePollResult>("github_poll_device_flow", { deviceCode }),
  githubLogout: () => invoke<void>("github_logout"),
  githubCheckBackup: () => invoke<GitHubBackupCheck>("github_check_backup"),
  githubBackupSessions: (customGroups: string[], commands?: QuickCommand[]) =>
    invoke<GitHubBackupResult>("github_backup_sessions", { customGroups, commands }),
  githubRestoreSessions: () => invoke<GitHubRestoreResult>("github_restore_sessions"),

  getLogInfo: (maxLines?: number) => invoke<LogInfo>("get_log_info", { maxLines: maxLines ?? 200 }),
  clearLogs: () => invoke<void>("clear_logs"),
  openLogDir: () => invoke<void>("open_log_dir"),

  sshConnect: (tabId: string, config: SessionConfig, cols: number, rows: number) =>
    invoke<void>("ssh_connect", { tabId, config, cols, rows }),
  sshWrite: (tabId: string, data: string) => invoke<void>("ssh_write", { tabId, data }),
  sshResize: (tabId: string, cols: number, rows: number) =>
    invoke<void>("ssh_resize", { tabId, cols, rows }),
  sshDisconnect: (tabId: string) => invoke<void>("ssh_disconnect", { tabId }),

  sftpList: (tabId: string, path: string, background = false) => invoke<DirListing>("sftp_list", { tabId, path }, background),
  sftpMkdir: (tabId: string, path: string) => invoke<void>("sftp_mkdir", { tabId, path }),
  sftpRename: (tabId: string, oldPath: string, newPath: string) =>
    invoke<void>("sftp_rename", { tabId, oldPath, newPath }),
  sftpDelete: (tabId: string, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete", { tabId, path, isDir }),
  sftpUpload: (tabId: string, localPath: string, remotePath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("sftp_upload", { tabId, transferId, localPath, remotePath, overwrite }),
  sftpDownload: (tabId: string, remotePath: string, localPath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("sftp_download", { tabId, transferId, remotePath, localPath, overwrite }),
  sftpCopy: (tabId: string, srcPath: string, dstPath: string, transferId?: string) =>
    invoke<void>("sftp_copy", { tabId, transferId, srcPath, dstPath }),
  transferControl: (tabId: string, action: "pause" | "run" | "cancel" | "remove" | "reset", transferId?: string) =>
    invoke<void>("transfer_control", { tabId, transferId, action }),
  remoteChmod: (tabId: string, path: string, mode: number, isFtp: boolean) =>
    invoke<void>("remote_chmod", { tabId, path, mode, isFtp }),

  ftpConnect: (tabId: string, config: SessionConfig) => invoke<void>("ftp_connect", { tabId, config }),
  ftpDisconnect: (tabId: string) => invoke<void>("ftp_disconnect", { tabId }),
  ftpList: (tabId: string, path: string, preserveCwd = false) =>
    invoke<DirListing>("ftp_list", { tabId, path, preserveCwd }),
  ftpMkdir: (tabId: string, path: string) => invoke<void>("ftp_mkdir", { tabId, path }),
  ftpRename: (tabId: string, oldPath: string, newPath: string) =>
    invoke<void>("ftp_rename", { tabId, oldPath, newPath }),
  ftpDelete: (tabId: string, path: string, isDir: boolean) =>
    invoke<void>("ftp_delete", { tabId, path, isDir }),
  ftpUpload: (tabId: string, localPath: string, remotePath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("ftp_upload", { tabId, transferId, localPath, remotePath, overwrite }),
  ftpDownload: (tabId: string, remotePath: string, localPath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("ftp_download", { tabId, transferId, remotePath, localPath, overwrite }),
  localList: (path: string, background = false) => invoke<DirListing>("local_list", { path }, background),
  localMkdir: (path: string) => invoke<void>("local_mkdir", { path }),
  localRename: (oldPath: string, newPath: string) => invoke<void>("local_rename", { oldPath, newPath }),
  localDelete: (path: string, isDir: boolean) => invoke<void>("local_delete", { path, isDir }),
  localCopy: (tabId: string, srcPath: string, dstPath: string, transferId?: string) =>
    invoke<void>("local_copy", { tabId, transferId, srcPath, dstPath }),
  openInExplorer: (path: string, select: boolean) => invoke<void>("open_in_explorer", { path, select }),
  openInEditor: (tabId: string, side: "local" | "remote", protocol: "ssh" | "ftp", filePath: string) =>
    invoke<void>("open_in_editor", {
      tabId,
      side,
      protocol,
      filePath,
      editor: localStorage.getItem("shellx.editor"),
    }),
};
