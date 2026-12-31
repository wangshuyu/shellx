import type { TerminalPacket } from "./terminalOutput";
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

// Only an existing batch may continue issuing file operations while locked.
export const fileApi = (batch?: string, batchTab?: string) => ({
  readComparisonFile: (
    tabId: string,
    protocol: "local" | "sftp" | "ftp",
    path: string,
    expectedSize: number,
    text = false,
  ) => invoke<string>("read_comparison_file", { batch, tabId, protocol, path, expectedSize, text }),
  transferStat: (tabId: string, path: string, local: boolean, ftp: boolean) =>
    invoke<[number, number, string | null]>("transfer_stat", { batch, tabId, path, local, ftp }, true),
  sftpList: (tabId: string, path: string, background = false) => invoke<DirListing>("sftp_list", { batch, tabId, path }, background),
  sftpMkdir: (tabId: string, path: string) => invoke<void>("sftp_mkdir", { batch, tabId, path }),
  sftpRename: (tabId: string, oldPath: string, newPath: string) =>
    invoke<void>("sftp_rename", { batch, tabId, oldPath, newPath }),
  sftpDelete: (tabId: string, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete", { batch, tabId, path, isDir }),
  sftpUpload: (tabId: string, localPath: string, remotePath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("sftp_upload", { batch, tabId, transferId, localPath, remotePath, overwrite }),
  sftpDownload: (tabId: string, remotePath: string, localPath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("sftp_download", { batch, tabId, transferId, remotePath, localPath, overwrite }),
  sftpCopy: (tabId: string, srcPath: string, dstPath: string, transferId?: string) =>
    invoke<void>("sftp_copy", { batch, tabId, transferId, srcPath, dstPath }),
  transferControl: (tabId: string, action: "pause" | "run" | "cancel" | "remove" | "reset", transferId?: string) =>
    invoke<void>("transfer_control", { batch, tabId, transferId: action === "run" ? batch : transferId, action }),
  remoteChmod: (tabId: string, path: string, mode: number, isFtp: boolean) =>
    invoke<void>("remote_chmod", { batch, tabId, path, mode, isFtp }),

  ftpConnect: (tabId: string, config: SessionConfig) => invoke<void>("ftp_connect", { batch, tabId, config }),
  ftpDisconnect: (tabId: string) => invoke<void>("ftp_disconnect", { batch, tabId }),
  ftpList: (tabId: string, path: string, preserveCwd = false) =>
    invoke<DirListing>("ftp_list", { batch, tabId, path, preserveCwd }),
  ftpMkdir: (tabId: string, path: string) => invoke<void>("ftp_mkdir", { batch, tabId, path }),
  ftpRename: (tabId: string, oldPath: string, newPath: string) =>
    invoke<void>("ftp_rename", { batch, tabId, oldPath, newPath }),
  ftpDelete: (tabId: string, path: string, isDir: boolean) =>
    invoke<void>("ftp_delete", { batch, tabId, path, isDir }),
  ftpUpload: (tabId: string, localPath: string, remotePath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("ftp_upload", { batch, tabId, transferId, localPath, remotePath, overwrite }),
  ftpDownload: (tabId: string, remotePath: string, localPath: string, overwrite: boolean, transferId?: string) =>
    invoke<void>("ftp_download", { batch, tabId, transferId, remotePath, localPath, overwrite }),
  localList: (path: string, background = false) => invoke<DirListing>("local_list", { batch, tabId: batchTab, path }, background),
  localMkdir: (path: string) => invoke<void>("local_mkdir", { batch, tabId: batchTab, path }),
  localRename: (oldPath: string, newPath: string) => invoke<void>("local_rename", { batch, tabId: batchTab, oldPath, newPath }),
  localDelete: (path: string, isDir: boolean) => invoke<void>("local_delete", { batch, tabId: batchTab, path, isDir }),
  localCopy: (tabId: string, srcPath: string, dstPath: string, transferId?: string) =>
    invoke<void>("local_copy", { batch, tabId, transferId, srcPath, dstPath }),
});

let readingSettings: Promise<AppSettings> | undefined;
function getAppSettings() {
  if (!readingSettings) {
    const read = invoke<AppSettings>("get_app_settings").finally(() => {
      if (readingSettings === read) readingSettings = undefined;
    });
    readingSettings = read;
  }
  return readingSettings;
}

export const api = {
  ...fileApi(),
  listSessions: () => invoke<SessionConfig[]>("list_sessions"),
  moveSession: (id: string, target: SessionDrop) =>
    invoke<SessionConfig[]>("move_session", { id, ...target }),
  changeGroup: (oldName: string | null, newName: string | null) =>
    invoke<string[]>("change_group", { oldName, newName }),
  importSessions: (incoming: SessionConfig[]) => invoke<SessionConfig[]>("import_sessions", { incoming }),
  scanXshellFiles: () => invoke<XshellScanResult>("scan_xshell_files"),
  upsertSession: (session: SessionConfig) => invoke<SessionConfig[]>("upsert_session", { session }),
  deleteSession: (id: string) => invoke<SessionConfig[]>("delete_session", { id }),

  lockWorkspace: () => invoke<void>("lock_workspace"),
  quitWorkspace: () => invoke<void>("quit_workspace"),
  createRecoveryKey: (password: string) => invoke<string>("create_recovery_key", { password }),
  recoverMasterPassword: (recovery: string, newPassword: string) => invoke<void>("recover_master_password", { recovery, newPassword }),
  masterPasswordStatus: () => invoke<MasterPasswordStatus>("master_password_status"),
  unlockMasterPassword: (password: string) => invoke<void>("unlock_master_password", { password }),
  setMasterPassword: (currentPassword: string | null, newPassword: string) =>
    invoke<void>("set_master_password", { currentPassword, newPassword }),
  removeMasterPassword: (currentPassword: string) =>
    invoke<void>("remove_master_password", { currentPassword }),

  getAppSettings,
  saveAppSettings: (settings: AppSettings) => {
    readingSettings = undefined;
    return invoke<AppSettings>("save_app_settings", { settings });
  },
  patchAppSettings: (patch: Partial<AppSettings>) => {
    readingSettings = undefined;
    return invoke<AppSettings>("patch_app_settings", { patch });
  },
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
  githubRestoreSessions: (backupPassword?: string, revision?: string) =>
    invoke<GitHubRestoreResult>("github_restore_sessions", { backupPassword, revision }),

  getLogInfo: (maxLines?: number) => invoke<LogInfo>("get_log_info", { maxLines: maxLines ?? 200 }),
  clearLogs: () => invoke<void>("clear_logs"),
  openLogDir: () => invoke<void>("open_log_dir"),

  sshLatency: (tabId: string) => invoke<number | null>("ssh_latency", { tabId }, true),
  sshConnect: (tabId: string, config: SessionConfig, cols: number, rows: number,
    receive: (packet: TerminalPacket, acknowledge: (bytes: number) => void) => void) => {
    const output = new Channel<TerminalPacket>();
    const acknowledge = (bytes: number) => void invoke<void>("ssh_consumed", { tabId, outputId: output.id, bytes }, true).catch(() => {});
    output.onmessage = packet => receive(packet, acknowledge);
    return invoke<void>("ssh_connect", { tabId, config, cols, rows, output });
  },
  sshWrite: (tabId: string, data: string) => invoke<void>("ssh_write", { tabId, data }),
  sshResize: (tabId: string, cols: number, rows: number) =>
    invoke<void>("ssh_resize", { tabId, cols, rows }),
  sshDisconnect: (tabId: string) => invoke<void>("ssh_disconnect", { tabId }),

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
