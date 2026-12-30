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
import { promptForm } from "./Prompt";
import { api } from "../api";
import { compareBackup } from "../backupComparison";
import type { DeviceCodeInfo, GitHubBackupCheck, GitHubStatus, GitHubRestoreResult } from "../types";

interface Props {
  customGroups: string[];
  backupChanges: { changedAt?: number } | null;
  onBackedUp: () => void;
  onRestored: (result: GitHubRestoreResult) => void;
}

function formatBackupTime(unixSec?: number): string {
  if (!unixSec) return "尚未备份";
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function GitHubAccountWidget({
  customGroups,
  backupChanges,
  onBackedUp,
  onRestored,
}: Props) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const refresh = () => void api.masterPasswordStatus().then(s => setReady(s.enabled && s.unlocked && s.backupReady)).catch(() => setReady(false));
    refresh();
    window.addEventListener("shellx:master-changed", refresh);
    return () => window.removeEventListener("shellx:master-changed", refresh);
  }, []);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<GitHubStatus>({ loggedIn: false });
  const [check, setCheck] = useState<GitHubBackupCheck | null>();
  const [showHint, setShowHint] = useState(false);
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
    setCheck(undefined);
    setShowHint(false);
    if (!status.loggedIn) return;
    let active = true;
    api.githubCheckBackup().then((result) => {
      if (!active) return;
      setCheck(result);
      setShowHint(!result.identical && result.cloudAt != null);
    }).catch((err) => {
      if (!active) return;
      setCheck(null);
      if (String(err).startsWith("GITHUB_AUTH_REQUIRED:")) handleSyncError(err);
    });
    return () => { active = false; };
  }, [status.loggedIn, status.login]);

  useEffect(() => {
    if (!showHint) return;
    const timeout = window.setTimeout(() => setShowHint(false), 8000);
    return () => window.clearTimeout(timeout);
  }, [showHint]);

  useEffect(() => {
    if (!open || busy) return;
    setShowHint(false);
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
  }, [open, busy]);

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

  const markSynced = (account: GitHubStatus, localEmpty: boolean) => {
    setStatus(account);
    const time = account.lastBackupAt ?? null;
    setCheck({ gistId: account.gistId ?? null, cloudAt: time, localAt: time, localEmpty, identical: true });
    setShowHint(false);
  };

  const handleBackup = async () => {
    setNotice(null);
    setBusy(true);
    try {
      if (!ready) throw Error("请先在安全与锁定中设置至少 8 个字符的主控密码。");
      if (check?.legacyPlain && !await ask("旧备份可能包含明文凭据。覆盖后 Gist 历史版本仍可能保留明文，建议核对历史并更换已暴露的凭据。继续创建加密备份吗？", { kind: "warning" })) return;
      const res = await api.githubBackupSessions(customGroups, includeCommands ? readCommands() : undefined);
      markSynced(res.account, !res.sessionCount && !customGroups.length && !res.favoriteCount);
      onBackedUp();
      setNotice({ kind: "ok", text: `已备份 ${res.sessionCount} 个会话和 ${res.favoriteCount} 项收藏到Secret Gist` });
    } catch (err) {
      handleSyncError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    const confirmed = await ask("恢复前会自动保存本机会话和设置的快照。恢复将覆盖本机会话和文件夹。若备份包含收藏夹，也会覆盖本机收藏。确定继续吗？", {
      title: "确认从云端恢复",
      kind: "warning",
      okLabel: "恢复",
      cancelLabel: "取消",
    });
    if (!confirmed) return;

    setNotice(null);
    setBusy(true);
    try {
      let res: GitHubRestoreResult;
      try {
        res = await api.githubRestoreSessions();
      } catch (error) {
        const prefix = "BACKUP_PASSWORD_REQUIRED:";
        if (!String(error).startsWith(prefix)) throw error;
        const revision = String(error).slice(prefix.length);
        const form = await promptForm("解锁云端备份", <>
          <p>输入备份时的主控密码。恢复新版备份会将这台电脑配对到同一主控密码，并替换本机原有的密码保护，旧的本机恢复密钥会失效。</p>
          <input type="password" name="password" autoComplete="off" required aria-label="备份主控密码" />
        </>, ["解锁并恢复"]);
        if (!form) return;
        res = await api.githubRestoreSessions(String(form.get("password")), revision);
      }
      window.dispatchEvent(new Event("shellx:master-changed"));
      onRestored(res);
      markSynced(res.account, !res.sessions.length && !res.customGroups.length && !res.favorites.length);
      if (res.commands && await ask("同时用云端的快捷命令覆盖本机命令吗？恢复后请先核对内容再执行。", {
        title: "恢复快捷命令", okLabel: "恢复命令", cancelLabel: "保留本机命令",
      })) {
        localStorage.setItem("shellx.commands", JSON.stringify(res.commands));
        window.dispatchEvent(new Event("shellx:commands-changed"));
      }
      setNotice({ kind: "ok", text: res.keptLocalFavorites ? "旧备份没有收藏夹，已恢复会话并保留本机收藏" : `已恢复 ${res.sessions.length} 个会话和 ${res.favorites.length} 项收藏` });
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

  const comparison = check && compareBackup(check, status.lastBackupAt, backupChanges);
  const checking = check === undefined;
  const label = comparison?.label ?? (checking ? "正在检查云备份…" : "暂时无法检查云备份");
  const unsynced = backupChanges && (!check?.identical || backupChanges.changedAt != null);
  const needsAttention = comparison?.differs || unsynced;
  const localNewer = label === "本地较新";
  const cloudNewer = label === "云端较新";
  const conflict = comparison?.bothChanged;
  const tone = conflict || check === null ? "error"
    : needsAttention || (check && !check.cloudAt) ? "warning"
    : checking ? "pending" : "success";
  const backupStatus = (
    <strong role="status" className={`gh-backup-status ${tone}`}>
      {conflict ? `${label}，两边都有改动，备份或恢复会覆盖另一边。`
        : localNewer || cloudNewer ? "较新" : label}
    </strong>
  );
  const gistId = check ? check.gistId : status.gistId;
  let backupGistUrl: string | null = null;
  if (gistId) {
    backupGistUrl = status.login
      ? `https://gist.github.com/${status.login}/${gistId}`
      : `https://gist.github.com/${gistId}`;
  } else if (status.login) {
    backupGistUrl = `https://gist.github.com/${status.login}`;
  }

  let avatarTitle = "登录 GitHub 以启用云会话备份";
  if (status.loggedIn) {
    avatarTitle = `GitHub: @${status.login}（${label}）`;
  }

  return (
    <div ref={rootRef} className="gh-account-anchor">
      {status.loggedIn && !open && showHint && comparison?.differs && (
        <button className="gh-backup-hint" onClick={() => setOpen(true)}>
          {comparison.bothChanged ? "两边都有改动，" : "会话备份 · "}{label}
        </button>
      )}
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
                {(conflict || (!localNewer && !cloudNewer)) && backupStatus}
                {check && (
                  <>
                    <div className="gh-backup-row">
                      <span>本地版本：{comparison?.localAt ? formatBackupTime(comparison.localAt) : "无时间记录"}</span>
                      {!conflict && localNewer && backupStatus}
                    </div>
                    <div className="gh-backup-row">
                      <span>云端备份：{formatBackupTime(check.cloudAt ?? undefined)}</span>
                      {!conflict && cloudNewer && backupStatus}
                    </div>
                  </>
                )}
                {backupGistUrl && (
                  <button
                    className="gh-gist-link"
                    title={backupGistUrl}
                    onClick={() => api.openExternalUrl(backupGistUrl).catch(console.error)}
                  >
                    <span className="gh-gist-url">
                      {gistId ? backupGistUrl : "查看我的 Gist"}
                    </span>
                    <ExternalLink size={12} />
                  </button>
                )}
              </div>

              {!ready && <div className="gh-details">新建备份需先在「安全与锁定」设置至少 8 个字符的主控密码。新电脑可直接恢复已加密的备份。</div>}
              {check?.legacyPlain && <div className="gh-details">检测到旧版明文数据。覆盖 Gist 无法清除历史版本，请检查历史并更换相关凭据。</div>}
              <label className="gh-details">
                <input type="checkbox" checked={includeCommands} onChange={e => setIncludeCommands(e.target.checked)} />
                包含快捷命令（随备份加密）
              </label>
              <div className="gh-actions">
                <button className="btn btn-primary gh-full-btn" disabled={!ready || checking || busy || loggingOut} onClick={handleBackup}>
                  <CloudUpload size={14} />
                  {busy ? "同步中..." : "立即备份到云端"}
                </button>
                <button className="btn gh-full-btn" disabled={checking || busy || loggingOut} onClick={handleRestore}>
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
                      整份备份经主控密码加密后保存到 GitHub Secret Gist。新设备首次恢复只需输入备份时的主控密码。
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
          <span className={`gh-online-dot ${needsAttention ? "dirty" : ""}`} />
        )}
      </button>
    </div>
  );
}
