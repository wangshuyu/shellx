import { readCommands } from "./TerminalTools";
import { useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  CloudDownload,
  CloudUpload,
  Copy,
  ExternalLink,
  LogOut,
  User,
} from "lucide-react";
import { api } from "../api";
import type { DeviceCodeInfo, GitHubStatus, SessionConfig } from "../types";

interface Props {
  customGroups: string[];
  hasUnsyncedChanges: boolean;
  onBackedUp: () => void;
  onRestored: (sessions: SessionConfig[], customGroups: string[]) => void;
}

function formatBackupTime(unixSec?: number): string {
  if (!unixSec) return "尚未备份";
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function GitHubAccountWidget({
  customGroups,
  hasUnsyncedChanges,
  onBackedUp,
  onRestored,
}: Props) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<GitHubStatus>({ loggedIn: false });
  const [showDetails, setShowDetails] = useState(false);
  const [deviceInfo, setDeviceInfo] = useState<DeviceCodeInfo | null>(null);
  const [codeState, setCodeState] = useState<"ready" | "copied" | "manual">("ready");
  const [pageOpened, setPageOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    let active = true;
    const subscription = listen("github:auth-required", () => {
      if (active) setStatus({ loggedIn: false });
    });
    subscription.then(() => api.githubStatus()).then((account) => {
      if (active) setStatus(account);
    }).catch(console.error);
    return () => {
      active = false;
      stopPolling();
      void subscription.then((unlisten) => unlisten()).catch(console.error);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleLogin = async () => {
    stopPolling();
    setNotice(null);
    setBusy(true);
    try {
      const info = await api.githubStartDeviceFlow();
      setCodeState("ready");
      setPageOpened(false);
      setDeviceInfo(info);

      const schedulePoll = (delaySec: number) => {
        const timer = window.setTimeout(async () => {
          try {
            const res = await api.githubPollDeviceFlow(info.deviceCode);
            if (pollTimerRef.current !== timer) return;
            if (res.status === "authorized" && res.account) {
              stopPolling();
              setStatus(res.account);
              setDeviceInfo(null);
              setNotice({ kind: "ok", text: "GitHub 登录成功" });
              return;
            }
            schedulePoll(res.slowDown ? delaySec + 5 : delaySec);
          } catch (err) {
            if (pollTimerRef.current !== timer) return;
            stopPolling();
            setDeviceInfo(null);
            setNotice({ kind: "err", text: String(err) });
          }
        }, Math.max(5, delaySec) * 1000);
        pollTimerRef.current = timer;
      };
      schedulePoll(info.interval || 5);
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeviceCode = async (openPage: boolean) => {
    if (!deviceInfo) return;
    setBusy(true);
    setNotice(null);
    try {
      if (!openPage || codeState !== "manual") {
        try {
          await navigator.clipboard.writeText(deviceInfo.userCode);
          setCodeState("copied");
        } catch {
          setCodeState("manual");
          return;
        }
      }
      if (openPage) {
        await api.openExternalUrl(deviceInfo.verificationUri);
        setPageOpened(true);
      }
    } catch {
      setNotice({ kind: "err", text: `无法打开浏览器，请手动访问 ${deviceInfo.verificationUri}` });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncError = (err: unknown) => {
    const message = String(err);
    if (message.startsWith("GITHUB_AUTH_REQUIRED:")) {
      // Keep the stored Gist association for reauthorization with the same account.
      setStatus({ loggedIn: false });
      setNotice({ kind: "err", text: "GitHub 登录已失效，请用原账号重新登录。本地会话和云端备份会保留。" });
      return;
    }
    setNotice({ kind: "err", text: message });
  };

  const [includeCommands, setIncludeCommands] = useState(false);

  const handleBackup = async () => {
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.githubBackupSessions(customGroups, includeCommands ? readCommands() : undefined);
      setStatus(res.account);
      onBackedUp();
      setNotice({ kind: "ok", text: `已备份 ${res.sessionCount} 个会话到私有 Gist` });
    } catch (err) {
      handleSyncError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    const confirmed = await ask("从 GitHub 云端恢复将覆盖当前本地会话配置，确定继续吗？", {
      title: "确认从云端恢复",
      kind: "warning",
      okLabel: "恢复",
      cancelLabel: "取消",
    });
    if (!confirmed) return;

    setNotice(null);
    setBusy(true);
    try {
      const res = await api.githubRestoreSessions();
      onRestored(res.sessions, res.customGroups);
      if (res.commands && await ask("同时用云端的快捷命令覆盖本机命令吗？恢复后请先核对内容再执行。", {
        title: "恢复快捷命令", okLabel: "恢复命令", cancelLabel: "保留本机命令",
      })) {
        localStorage.setItem("shellx.commands", JSON.stringify(res.commands));
        window.dispatchEvent(new Event("shellx:commands-changed"));
      }
      api.githubStatus().then(setStatus).catch(console.error);
      setNotice({ kind: "ok", text: `已恢复 ${res.sessions.length} 个会话` });
    } catch (err) {
      handleSyncError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      const confirmed = await ask("确定退出 GitHub 登录吗？本地会话和已有云备份会保留。", {
        title: "退出 GitHub 登录",
        kind: "warning",
        okLabel: "退出登录",
        cancelLabel: "取消",
      });
      if (!confirmed) return;
      await api.githubLogout();
      stopPolling();
      setStatus({ loggedIn: false });
      setDeviceInfo(null);
      setNotice(null);
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setLoggingOut(false);
    }
  };

  let backupGistUrl: string | null = null;
  if (status.gistId) {
    backupGistUrl = status.login
      ? `https://gist.github.com/${status.login}/${status.gistId}`
      : `https://gist.github.com/${status.gistId}`;
  } else if (status.login) {
    backupGistUrl = `https://gist.github.com/${status.login}`;
  }

  let avatarTitle = "登录 GitHub 以启用云会话备份";
  if (status.loggedIn) {
    avatarTitle = hasUnsyncedChanges
      ? `GitHub: @${status.login}（有未备份的本地变更）`
      : `GitHub: @${status.login}`;
  }

  return (
    <div ref={rootRef} className="gh-account-anchor">
      {open && (
        <div className="gh-popover">
          {status.loggedIn ? (
            <div className="gh-card-body">
              <div className="gh-user-row">
                {status.avatarUrl ? (
                  <img className="gh-user-avatar" src={status.avatarUrl} alt={status.login ?? ""} />
                ) : (
                  <div className="gh-user-avatar fallback">
                    <User size={18} />
                  </div>
                )}
                <div className="gh-user-meta">
                  <div className="gh-user-name">{status.name || status.login}</div>
                  <div className="gh-user-login">@{status.login}</div>
                </div>
              </div>

              <div className="gh-backup-meta">
                <div className="gh-backup-row">
                  <span>上次云备份：{formatBackupTime(status.lastBackupAt)}</span>
                  {hasUnsyncedChanges && <span className="gh-dirty-badge">未同步</span>}
                </div>
                {backupGistUrl && (
                  <button
                    className="gh-gist-link"
                    title={backupGistUrl}
                    onClick={() => api.openExternalUrl(backupGistUrl).catch(console.error)}
                  >
                    <span className="gh-gist-url">
                      {status.gistId ? backupGistUrl : `查看我的 Gist（尚未生成备份）`}
                    </span>
                    <ExternalLink size={12} />
                  </button>
                )}
              </div>

              <label className="gh-details">
                <input type="checkbox" checked={includeCommands} onChange={e => setIncludeCommands(e.target.checked)} />
                包含快捷命令（明文，请勿包含密码）
              </label>
              <div className="gh-actions">
                <button className="btn btn-primary gh-full-btn" disabled={busy || loggingOut} onClick={handleBackup}>
                  <CloudUpload size={14} />
                  {busy ? "同步中..." : "立即备份到云端"}
                </button>
                <button className="btn gh-full-btn" disabled={busy || loggingOut} onClick={handleRestore}>
                  <CloudDownload size={14} />
                  从云端恢复
                </button>
              </div>

              {notice && <div className={`gh-notice ${notice.kind}`}>{notice.text}</div>}

              <div className="gh-card-footer">
                <button className="gh-link-btn danger" disabled={busy || loggingOut} onClick={handleLogout}>
                  <LogOut size={13} />
                  退出登录
                </button>
              </div>
            </div>
          ) : (
            <div className="gh-card-body">
              {deviceInfo ? (
                <div className="gh-form">
                  <strong className="gh-lead">GitHub 登录授权码</strong>
                  <div className="gh-device-code-row">
                    <span className="gh-device-code">{deviceInfo.userCode}</span>
                    <button
                      className="icon-btn"
                      title="复制授权码"
                      disabled={busy}
                      onClick={() => handleDeviceCode(false)}
                    >
                      {codeState === "copied" ? <Check size={18} /> : <Copy size={18} />}
                    </button>
                  </div>
                  <div className="gh-lead">
                    在 GitHub 页面粘贴授权码，点击 Continue。<br />
                    确认授权后，ShellX 会自动完成登录。
                  </div>
                  {codeState === "manual" && (
                    <div className="gh-notice err" role="alert">自动复制失败，请选中上方授权码手动复制，再前往 GitHub。</div>
                  )}
                  <button
                    className="btn btn-primary gh-full-btn"
                    disabled={busy}
                    onClick={() => handleDeviceCode(true)}
                  >
                    <ExternalLink size={16} />
                    {codeState === "manual" ? "前往 GitHub" : "复制授权码并前往 GitHub"}
                  </button>
                  {pageOpened && <div className="gh-details" role="status">等待 GitHub 授权完成…</div>}
                  <button
                    className="gh-link-btn"
                    disabled={busy}
                    onClick={() => {
                      stopPolling();
                      setDeviceInfo(null);
                      setNotice(null);
                    }}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <>
                  <div className="gh-lead">用 GitHub 登录以启用云会话备份。</div>
                  <button
                    className="gh-link-btn"
                    onClick={() => setShowDetails((v) => !v)}
                  >
                    更多详情
                  </button>
                  {showDetails && (
                    <div className="gh-details">
                      登录可将当前会话配置与目录同步到你的私有 GitHub Gist，更换设备时一键恢复；启用主控密码时云端仍保留密文。
                    </div>
                  )}
                  <button
                    className="btn gh-login-btn"
                    disabled={busy}
                    onClick={handleLogin}
                  >
                    {busy ? "正在连接 GitHub..." : "GitHub 快捷登录"}
                  </button>
                </>
              )}

              {notice && <div className={`gh-notice ${notice.kind}`}>{notice.text}</div>}
            </div>
          )}
        </div>
      )}

      <button
        className={`gh-avatar-btn ${status.loggedIn ? "logged-in" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title={avatarTitle}
      >
        {status.loggedIn && status.avatarUrl ? (
          <img src={status.avatarUrl} alt={status.login ?? "GitHub"} />
        ) : (
          <User size={18} />
        )}
        {status.loggedIn && (
          <span className={`gh-online-dot ${hasUnsyncedChanges ? "dirty" : ""}`} />
        )}
      </button>
    </div>
  );
}
