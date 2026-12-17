import { useEffect, useState } from "react";
import {
  FileText,
  FolderOpen,
  Lock,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import type { AppSettings, LogInfo, UpdateCheckResult } from "../types";

export type SettingsTab = "transfer" | "logs" | "security" | "update";

const COMMON_EXCLUDE_PRESETS = [
  "node_modules",
  ".git",
  "__pycache__",
  "*.pdb",
  "*.log",
  ".DS_Store",
  "target",
  "dist",
];

interface Props {
  open: boolean;
  initialTab?: SettingsTab;
  initialUpdateResult?: UpdateCheckResult | null;
  onClose: () => void;
  onUpdateFound?: (res: UpdateCheckResult) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsModal({
  open,
  initialTab = "transfer",
  initialUpdateResult = null,
  onClose,
  onUpdateFound,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [transferConcurrency, setTransferConcurrency] = useState<number>(3);
  const [excludeRulesText, setExcludeRulesText] = useState<string>("");
  const [settings, setSettings] = useState<AppSettings>({
    logEnabled: true,
    logRetentionDays: 20,
    autoCheckUpdate: true,
    updateCheckIntervalDays: 7,
    updateUrl: "",
    lastUpdateCheck: 0,
    transferConcurrency: 3,
    transferExcludeRules: "",
    localHiddenPaths: {},
    showHidden: true,
    sftpSplitRatio: 50,
    transferPanelHeight: 190,
    sidebarWidth: 256,
    showManagerOnStartup: false,
    customGroups: [],
    backupDirty: false,
  });
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Logs state
  const [logInfo, setLogInfo] = useState<LogInfo | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);

  // Master password state
  const [masterEnabled, setMasterEnabled] = useState(false);
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");

  // Update state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(initialUpdateResult);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setNotice(null);
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");
    if (initialUpdateResult) setUpdateResult(initialUpdateResult);

    api
      .getAppSettings()
      .then((cfg) => {
        setSettings(cfg);
        setTransferConcurrency(cfg.transferConcurrency);
        setExcludeRulesText(cfg.transferExcludeRules);
      })
      .catch(() => {});
    api.masterPasswordStatus().then((s) => setMasterEnabled(s.enabled)).catch(() => {});
    refreshLogs();
  }, [open, initialTab, initialUpdateResult]);

  const updateConcurrency = (n: number) => {
    setTransferConcurrency(n);
    api
      .patchAppSettings({ transferConcurrency: n })
      .then((saved) => {
        setSettings(saved);
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }));
  };

  const updateExcludeRulesText = (text: string) => {
    setExcludeRulesText(text);
    api
      .patchAppSettings({ transferExcludeRules: text })
      .then((saved) => {
        setSettings(saved);
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }));
  };

  const addPresetRule = (rule: string) => {
    const existing = excludeRulesText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.some((r) => r.toLowerCase() === rule.toLowerCase())) return;
    updateExcludeRulesText([...existing, rule].join("\n"));
  };

  const refreshLogs = async () => {
    setLoadingLog(true);
    try {
      const info = await api.getLogInfo(200);
      setLogInfo(info);
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setLoadingLog(false);
    }
  };

  const handleSaveSettings = async (next: AppSettings) => {
    setSettings(next);
    try {
      const saved = await api.patchAppSettings({
        logEnabled: next.logEnabled,
        logRetentionDays: next.logRetentionDays,
        autoCheckUpdate: next.autoCheckUpdate,
        updateCheckIntervalDays: next.updateCheckIntervalDays,
        updateUrl: next.updateUrl,
      });
      setSettings(saved);
      window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      setNotice({ kind: "ok", text: "设置已保存" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  };

  const handleClearLogs = async () => {
    try {
      await api.clearLogs();
      await refreshLogs();
      setNotice({ kind: "ok", text: "已清空全部日志文件" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  };

  const handleSetMasterPassword = async () => {
    setNotice(null);
    if (newPw.trim().length < 6) {
      setNotice({ kind: "err", text: "新主控密码长度不能少于 6 位" });
      return;
    }
    if (newPw !== confirmPw) {
      setNotice({ kind: "err", text: "两次输入的新密码不一致" });
      return;
    }
    try {
      await api.setMasterPassword(masterEnabled ? currentPw : null, newPw);
      setMasterEnabled(true);
      setCurrentPw("");
      setNewPw("");
      setConfirmPw("");
      setNotice({ kind: "ok", text: "主控密码已生效，所有会话密码已加密存储" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  };

  const handleRemoveMasterPassword = async () => {
    setNotice(null);
    if (!currentPw) {
      setNotice({ kind: "err", text: "请输入当前主控密码以取消保护" });
      return;
    }
    try {
      await api.removeMasterPassword(currentPw);
      setMasterEnabled(false);
      setCurrentPw("");
      setNewPw("");
      setConfirmPw("");
      setNotice({ kind: "ok", text: "已取消主控密码保护" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  };

  const handleCheckUpdate = async () => {
    setNotice(null);
    setCheckingUpdate(true);
    try {
      await api.patchAppSettings({
        autoCheckUpdate: settings.autoCheckUpdate,
        updateCheckIntervalDays: settings.updateCheckIntervalDays,
        updateUrl: settings.updateUrl,
      });
      const res = await api.checkForUpdates(settings.updateUrl);
      setUpdateResult(res);
      if (res.hasUpdate) {
        onUpdateFound?.(res);
        setNotice({ kind: "ok", text: `发现新版本 v${res.latestVersion}` });
      } else {
        setNotice({ kind: "ok", text: `当前已是最新版本 (v${res.currentVersion})` });
      }
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setCheckingUpdate(false);
    }
  };

  if (!open) return null;

  return (
    <div className="modal-backdrop">
      <div className="modal settings-modal">
        <div className="modal-header">
          <span>系统设置</span>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="settings-tabs">
          <button
            className={`settings-tab-btn ${tab === "transfer" ? "active" : ""}`}
            onClick={() => {
              setTab("transfer");
              setNotice(null);
            }}
          >
            <SlidersHorizontal size={13} />
            传输设置
          </button>
          <button
            className={`settings-tab-btn ${tab === "logs" ? "active" : ""}`}
            onClick={() => {
              setTab("logs");
              setNotice(null);
            }}
          >
            <FileText size={13} />
            日志文件
          </button>
          <button
            className={`settings-tab-btn ${tab === "security" ? "active" : ""}`}
            onClick={() => {
              setTab("security");
              setNotice(null);
            }}
          >
            <Lock size={13} />
            主控密码
          </button>
          <button
            className={`settings-tab-btn ${tab === "update" ? "active" : ""}`}
            onClick={() => {
              setTab("update");
              setNotice(null);
            }}
          >
            <RefreshCw size={13} />
            自动更新
          </button>
        </div>

        <div className="modal-body settings-body">
          {notice && (
            <div className={`settings-notice ${notice.kind}`}>{notice.text}</div>
          )}

          {tab === "transfer" && (
            <>
              <div className="form-field">
                <label>文件夹并发传输数（SFTP / 本地复制生效）</label>
                <div className="concurrency-group">
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`concurrency-btn ${transferConcurrency === n ? "active" : ""}`}
                      onClick={() => updateConcurrency(n)}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-field">
                <div className="settings-inline-row">
                  <label>文件过滤规则（传输文件夹时自动跳过匹配的文件/目录，每行一条，支持 * 通配符）</label>
                  {excludeRulesText.trim() && (
                    <button
                      type="button"
                      className="transfer-action-btn"
                      onClick={() => updateExcludeRulesText("")}
                    >
                      清空规则
                    </button>
                  )}
                </div>
                <textarea
                  className="filter-textarea"
                  rows={6}
                  placeholder={"例如：\nnode_modules\n.git\n*.pdb\n*.log"}
                  value={excludeRulesText}
                  onChange={(e) => updateExcludeRulesText(e.target.value)}
                />
                <div className="filter-presets">
                  {COMMON_EXCLUDE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="filter-preset-chip"
                      onClick={() => addPresetRule(preset)}
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {tab === "logs" && (
            <>
              <div className="settings-inline-row">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={settings.logEnabled}
                    onChange={(e) =>
                      handleSaveSettings({ ...settings, logEnabled: e.target.checked })
                    }
                  />
                  <span>将日志信息保存为文件（按天记录）</span>
                </label>
                <div className="settings-num-field">
                  <span>保留天数</span>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={settings.logRetentionDays}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        logRetentionDays: Math.max(1, Number(e.target.value) || 20),
                      })
                    }
                    onBlur={() => handleSaveSettings(settings)}
                  />
                </div>
              </div>

              <div className="settings-meta-row">
                <span className="settings-path" title={logInfo?.logDir}>
                  目录：{logInfo?.logDir ?? "加载中..."}
                  {logInfo ? `（${logInfo.fileCount} 个文件，${formatBytes(logInfo.totalBytes)}）` : ""}
                </span>
                <div className="settings-btn-group">
                  <button className="btn btn-sm" onClick={() => api.openLogDir().catch(() => {})}>
                    <FolderOpen size={12} />
                    打开文件夹
                  </button>
                  <button className="btn btn-sm" onClick={refreshLogs} disabled={loadingLog}>
                    <RefreshCw size={12} />
                    刷新
                  </button>
                  <button className="btn btn-sm" onClick={handleClearLogs}>
                    <Trash2 size={12} />
                    清空日志
                  </button>
                </div>
              </div>

              <pre className="log-preview">
                {logInfo?.recentLines || "暂无日志记录"}
              </pre>
            </>
          )}

          {tab === "security" && (
            <>
              <div className={`security-banner ${masterEnabled ? "enabled" : ""}`}>
                <ShieldCheck size={16} />
                <span>
                  {masterEnabled
                    ? "主控密码已启用：所有会话密码均以 AES-256-GCM 加密存储，启动时需输入解锁。"
                    : "主控密码未启用：设置后将自动加密本地会话密码并在启动时提供保护。"}
                </span>
              </div>

              {masterEnabled && (
                <div className="form-field">
                  <label>当前主控密码</label>
                  <input
                    type="password"
                    value={currentPw}
                    onChange={(e) => setCurrentPw(e.target.value)}
                    placeholder="修改或取消前请输入当前主控密码"
                  />
                </div>
              )}

              <div className="form-field">
                <label>{masterEnabled ? "新主控密码" : "设置主控密码"}</label>
                <input
                  type="password"
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                  placeholder="至少 6 位字符"
                />
              </div>

              <div className="form-field">
                <label>确认主控密码</label>
                <input
                  type="password"
                  value={confirmPw}
                  onChange={(e) => setConfirmPw(e.target.value)}
                  placeholder="再次输入主控密码"
                />
              </div>

              <div className="settings-btn-group">
                <button className="btn btn-primary" onClick={handleSetMasterPassword}>
                  {masterEnabled ? "修改主控密码" : "启用主控密码"}
                </button>
                {masterEnabled && (
                  <button className="btn" onClick={handleRemoveMasterPassword}>
                    取消主控密码
                  </button>
                )}
              </div>
            </>
          )}

          {tab === "update" && (
            <>
              <div className="settings-inline-row">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={settings.autoCheckUpdate}
                    onChange={(e) =>
                      handleSaveSettings({ ...settings, autoCheckUpdate: e.target.checked })
                    }
                  />
                  <span>启动时自动检查更新</span>
                </label>
                <div className="settings-num-field">
                  <span>检查间隔（天）</span>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={settings.updateCheckIntervalDays}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        updateCheckIntervalDays: Math.max(1, Number(e.target.value) || 7),
                      })
                    }
                    onBlur={() => handleSaveSettings(settings)}
                  />
                </div>
              </div>

              <div className="form-field">
                <label>更新检查地址（支持 GitHub Releases API 或自定义 JSON）</label>
                <input
                  value={settings.updateUrl}
                  onChange={(e) => setSettings({ ...settings, updateUrl: e.target.value })}
                  onBlur={() => handleSaveSettings(settings)}
                  placeholder="https://api.github.com/repos/<owner>/<repo>/releases/latest"
                />
              </div>

              <div className="settings-btn-group">
                <button
                  className="btn btn-primary"
                  onClick={handleCheckUpdate}
                  disabled={checkingUpdate}
                >
                  <RefreshCw size={13} className={checkingUpdate ? "spin" : ""} />
                  {checkingUpdate ? "正在检查..." : "立即检查更新"}
                </button>
                {updateResult?.hasUpdate && updateResult.downloadUrl && (
                  <button
                    className="btn"
                    onClick={() => api.openExternalUrl(updateResult.downloadUrl!).catch(() => {})}
                  >
                    前往下载 v{updateResult.latestVersion}
                  </button>
                )}
              </div>

              {updateResult && (
                <div className="update-card">
                  <div>
                    当前版本：<strong>v{updateResult.currentVersion}</strong> · 最新版本：
                    <strong>v{updateResult.latestVersion}</strong>
                  </div>
                  {updateResult.releaseNotes && (
                    <pre className="log-preview" style={{ height: 110, marginTop: 8 }}>
                      {updateResult.releaseNotes}
                    </pre>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn btn-primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
