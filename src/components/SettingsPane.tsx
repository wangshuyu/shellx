import { whenTransfersFinish } from "../activeTransfers";
import { promptForm } from "./Prompt";
import { useCallback, useEffect, useRef, useState } from "react";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { getVersion } from "@tauri-apps/api/app";
import {
  ArrowLeftRight,
  CalendarClock,
  Compass,
  Download,
  ExternalLink,
  EyeOff,
  FileText,
  FolderOpen,
  Globe,
  Keyboard,
  LayoutList,
  Lock,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Timer,
  Trash2,
  Type,
  Palette,
  MousePointerClick,
} from "lucide-react";
import { api } from "../api";
import { TERMINAL_THEMES } from "../terminalThemes";
import type { AppSettings, LogInfo, SessionConfig, UpdateCheckResult } from "../types";

export type SettingsTab = "general" | "terminal" | "transfer" | "logs" | "security" | "update";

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
  sessions: SessionConfig[];
  visible: boolean;
  activeCategory: SettingsTab;
  onCategoryChange: (tab: SettingsTab) => void;
  updateResult: UpdateCheckResult | null;
  onUpdateChecked: (res: UpdateCheckResult) => void;
  showOnStartup: boolean;
  onToggleShowOnStartup: (val: boolean) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(unixSec: number): string {
  if (!unixSec) return "尚未检查";
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ToggleSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`settings-switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="settings-switch-text">{checked ? "开" : "关"}</span>
      <span className="settings-switch-track">
        <span className="settings-switch-thumb" />
      </span>
    </button>
  );
}

const NAV_ITEMS: { id: SettingsTab; label: string; icon: typeof Compass }[] = [
  { id: "general", label: "常规", icon: Compass },
  { id: "terminal", label: "终端", icon: Terminal },
  { id: "transfer", label: "传输设置", icon: ArrowLeftRight },
  { id: "logs", label: "日志管理", icon: FileText },
  { id: "security", label: "安全与锁定", icon: ShieldCheck },
  { id: "update", label: "更新", icon: Download },
];

export function SettingsPane({
  sessions,
  visible,
  activeCategory,
  onCategoryChange,
  updateResult,
  onUpdateChecked,
  showOnStartup,
  onToggleShowOnStartup,
}: Props) {
  const [transferConcurrency, setTransferConcurrency] = useState<number>(3);
  const [excludeRulesText, setExcludeRulesText] = useState<string>("");
  const [globalExcludeRulesText, setGlobalExcludeRulesText] = useState<string>("");
  const [settings, setSettings] = useState<AppSettings>({
    logEnabled: true,
    logRetentionDays: 20,
    autoCheckUpdate: true,
    updateCheckIntervalDays: 7,
    updateUrl: "",
    lastUpdateCheck: 0,
    transferConcurrency: 3,
    transferExcludeRules: "",
    globalExcludeRules: "",
    localHiddenPaths: {},
    remoteHiddenPaths: {},
    showHidden: true,
    sftpSplitRatio: 50,
    transferPanelHeight: 190,
    sidebarWidth: 256,
    collapsedGroups: [],
    favorites: [],
    showManagerOnStartup: false,
    customGroups: [],
    backupDirty: false,
    terminalTheme: "xshell-dark",
    terminalFontSize: 14,
    terminalScrollback: 10000,
    terminalLineHeight: 1.12,
    terminalCursorStyle: "block",
    terminalCopyOnSelect: true,
    terminalRightClickPaste: false,
    lockOnWindows: false, lockOnHide: false, idleLockMinutes: 0,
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
  const [installProgress, setInstallProgress] = useState("");
  const [appVersion, setAppVersion] = useState<string>();
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);
  const [editorPath, setEditorPath] = useState(() => localStorage.getItem("shellx.editor") || "");

  const handleChooseEditor = async () => {
    const file = await open({ multiple: false, filters: [{ name: "编辑器", extensions: ["exe"] }] });
    if (typeof file === "string" && file) {
      localStorage.setItem("shellx.editor", file);
      setEditorPath(file);
    }
  };

  const handleResetEditor = () => {
    localStorage.removeItem("shellx.editor");
    setEditorPath("");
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

  useEffect(() => {
    if (!visible) return;
    setNotice(null);
    setEditorPath(localStorage.getItem("shellx.editor") || "");
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");

    api
      .getAppSettings()
      .then((cfg) => {
        setSettings(cfg);
        setTransferConcurrency(cfg.transferConcurrency);
        setExcludeRulesText(cfg.transferExcludeRules);
        setGlobalExcludeRulesText(cfg.globalExcludeRules);
      })
      .catch(() => {});
    api.masterPasswordStatus().then((s) => setMasterEnabled(s.enabled)).catch(() => {});
    refreshLogs();
  }, [visible]);

  const [restoring, setRestoring] = useState(false);
  const excludedGroups = [
    { id: null, label: "本地", paths: Object.values(settings.localHiddenPaths) },
    ...Object.entries(settings.remoteHiddenPaths ?? {}).map(([id, paths]) => {
      const session = sessions.find(item => item.id === id);
      return { id, label: session ? "远程 · " + session.name + " (" + session.host + ")" : "远程 · " + id, paths };
    }),
  ].filter(group => group.paths.length);

  const restoreExcluded = async (id: string | null, path?: string) => {
    setRestoring(true);
    try {
      const patch: Partial<AppSettings> = {};
      if (id === null) {
        patch.localHiddenPaths = Object.fromEntries(
          Object.entries(settings.localHiddenPaths).filter(([, value]) => path !== undefined && value !== path)
        );
      } else {
        const remote = { ...settings.remoteHiddenPaths };
        remote[id] = path === undefined ? [] : remote[id].filter(value => value !== path);
        if (!remote[id].length) delete remote[id];
        patch.remoteHiddenPaths = remote;
      }
      const saved = await api.patchAppSettings(patch);
      setSettings(saved);
      window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
    } catch (error) {
      setNotice({ kind: "err", text: String(error) });
    } finally {
      setRestoring(false);
    }
  };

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

  const patchTerminalSettings = (patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
    api
      .patchAppSettings(patch)
      .then((saved) => {
        setSettings(saved);
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }));
  };

  const pendingRules = useRef<Partial<AppSettings>>({});
  const saveTimer = useRef<number | undefined>(undefined);
  const saveRules = useCallback(() => {
    clearTimeout(saveTimer.current);
    const patch = pendingRules.current;
    if (!Object.keys(patch).length) return;
    pendingRules.current = {};
    api.patchAppSettings(patch)
      .then(saved => {
        setSettings(saved);
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      })
      .catch(e => setNotice({ kind: "err", text: String(e) }));
  }, []);
  useEffect(() => () => saveRules(), [saveRules, visible, activeCategory]);
  const scheduleRules = (patch: Partial<AppSettings>) => {
    Object.assign(pendingRules.current, patch);
    clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(saveRules, 300);
  };
  const updateExcludeRulesText = (text: string) => {
    setExcludeRulesText(text);
    scheduleRules({ transferExcludeRules: text });
  };

  const addPresetRule = (rule: string) => {
    const existing = excludeRulesText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.some((r) => r.toLowerCase() === rule.toLowerCase())) return;
    updateExcludeRulesText([...existing, rule].join("\n"));
  };

  const updateGlobalExcludeRulesText = (text: string) => {
    setGlobalExcludeRulesText(text);
    scheduleRules({ globalExcludeRules: text });
  };

  const addGlobalPresetRule = (rule: string) => {
    const existing = globalExcludeRulesText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.some((r) => r.toLowerCase() === rule.toLowerCase())) return;
    updateGlobalExcludeRulesText([...existing, rule].join("\n"));
  };

  const handleSaveSettings = async (next: AppSettings, silent = false) => {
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
      if (!silent) setNotice({ kind: "ok", text: "设置已保存" });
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

  const createRecovery = async () => {
    const form = await promptForm("生成本机恢复密钥", <><p>旧的本机恢复密钥将失效。请输入当前主控密码。</p>
      <input name="password" type="password" required autoComplete="off" aria-label="当前主控密码" /></>, ["生成"]);
    if (!form) return;
    try {
      const key = await api.createRecoveryKey(String(form.get("password")));
      await promptForm("请离线保存恢复密钥", <>
        <p>仅显示这一次。可在本机锁定页重设密码。不要与备份存放在一起。</p>
        <input readOnly value={key} style={{width:"100%"}} aria-label="恢复密钥" onFocus={e => e.currentTarget.select()} />
      </>, ["已保存"]);
    } catch (e) { setNotice({ kind: "err", text: String(e) }); }
  };

  const handleSetMasterPassword = async () => {
    setNotice(null);
    if (Array.from(newPw.trim()).length < 8) {
      setNotice({ kind: "err", text: "新主控密码长度不能少于 8 个字符" });
      return;
    }
    if (newPw !== confirmPw) {
      setNotice({ kind: "err", text: "两次输入的新密码不一致" });
      return;
    }
    try {
      await api.setMasterPassword(masterEnabled ? currentPw : null, newPw);
      setMasterEnabled(true);
      window.dispatchEvent(new Event("shellx:master-changed"));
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
      if (!await ask("取消后本机普通会话凭据将以明文保存，无法创建云备份。已上传的备份仍需原密码。是否继续？", { kind: "warning" })) return;
      await api.removeMasterPassword(currentPw);
      setMasterEnabled(false);
      window.dispatchEvent(new Event("shellx:master-changed"));
      setCurrentPw("");
      setNewPw("");
      setConfirmPw("");
      setNotice({ kind: "ok", text: "已取消主控密码保护" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateResult?.canInstall || installProgress || checkingUpdate) return;
    const version = updateResult.latestVersion;
    setInstallProgress("等待确认");
    try {
      const confirmed = await ask(
        `下载安装 v${version} 后，ShellX 将自动重启并断开所有连接。请先保存工作，等文件传输完成后再继续。`,
        { title: "更新 ShellX", kind: "warning", okLabel: "下载并安装", cancelLabel: "取消" },
      );
      if (!confirmed) return;
      setNotice(null);
      setInstallProgress("正在获取安装包");
      await whenTransfersFinish("更新", promptForm, () => api.installUpdate(version, setInstallProgress));
    } catch (error) {
      setNotice({ kind: "err", text: String(error) });
    } finally {
      setInstallProgress("");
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
      onUpdateChecked(res);
      setSettings((prev) => ({ ...prev, lastUpdateCheck: res.checkedAt }));
      setNotice(null);
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setCheckingUpdate(false);
    }
  };

  if (!visible) return null;

  return (
    <div className="settings-page">
      <aside className="settings-nav" aria-label="设置分类">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeCategory === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`settings-nav-item ${active ? "active" : ""}`}
              onClick={() => {
                onCategoryChange(item.id);
                setNotice(null);
              }}
            >
              <Icon size={15} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </aside>

      <section className="settings-content">
        <div className="settings-content-inner">
          {notice && activeCategory !== "update" && (
            <div className={`settings-notice ${notice.kind}`}>{notice.text}</div>
          )}

          {activeCategory === "general" && (
            <>
              <h2 className="settings-section-title">常规</h2>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <LayoutList size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">启动时打开会话管理器</div>
                    <div className="settings-card-desc">
                      应用启动后自动弹出全部会话列表，方便快速选择并连接主机。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <ToggleSwitch
                    checked={showOnStartup}
                    onChange={onToggleShowOnStartup}
                    label="启动时打开会话管理器"
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <FolderOpen size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">本地配置与数据目录</div>
                    <div className="settings-card-desc">
                      查看 sessions.json、settings.json 与加密凭据所在的本地目录。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openAppDir().catch(console.error)}
                  >
                    <FolderOpen size={13} />
                    打开目录
                  </button>
                </div>
              </div>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Keyboard size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">内置快捷键</div>
                    <div className="settings-card-desc">
                      避免与终端内 Ctrl 组合键冲突，全局视图切换统一使用 Alt 快捷键。
                    </div>
                  </div>
                </div>
                <div className="settings-shortcut-grid">
                  <div className="settings-shortcut-item">
                    <span>打开/关闭会话管理</span>
                    <kbd>Alt + O</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>显示/隐藏左侧会话栏</span>
                    <kbd>Alt + B</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>切换 Shell 终端视图</span>
                    <kbd>Alt + 1</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>切换 SFTP 文件视图</span>
                    <kbd>Alt + 2</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>切换 Shell + SFTP 分屏</span>
                    <kbd>Alt + 3</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>显示/隐藏底部日志面板</span>
                    <kbd>Alt + L</kbd>
                  </div>
                </div>
              </div>
            </>
          )}

          {activeCategory === "terminal" && (
            <>
              <h2 className="settings-section-title">终端外观与交互</h2>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-head">
                  <div className="settings-card-left">
                    <div className="settings-card-icon">
                      <Palette size={16} />
                    </div>
                    <div className="settings-card-info">
                      <div className="settings-card-title">配色主题</div>
                      <div className="settings-card-desc">
                        内置 Xshell 风格柔和 16 色调色板，切换后立即应用到所有已打开的终端标签页。
                      </div>
                    </div>
                  </div>
                </div>
                <div className="term-theme-grid">
                  {TERMINAL_THEMES.map((preset) => {
                    const active = settings.terminalTheme === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`term-theme-card ${active ? "active" : ""}`}
                        onClick={() => patchTerminalSettings({ terminalTheme: preset.id })}
                      >
                        <div
                          className="term-theme-preview"
                          style={{
                            background: preset.theme.background,
                            color: preset.theme.foreground,
                          }}
                        >
                          <span style={{ color: preset.theme.green }}>user@host</span>
                          <span>:</span>
                          <span style={{ color: preset.theme.blue }}>~/app</span>
                          <span>$ ls</span>
                          <div className="term-theme-dots">
                            <span style={{ background: preset.theme.red }} />
                            <span style={{ background: preset.theme.green }} />
                            <span style={{ background: preset.theme.yellow }} />
                            <span style={{ background: preset.theme.blue }} />
                            <span style={{ background: preset.theme.cyan }} />
                          </div>
                        </div>
                        <span className="term-theme-name">{preset.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Type size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">字号与行高</div>
                    <div className="settings-card-desc">
                      在终端内也可随时用 Ctrl + 滚轮 或 Ctrl + +/-/0 实时缩放字号。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right" style={{ gap: 8 }}>
                  <div className="concurrency-group">
                    {[12, 13, 14, 15, 16, 18].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        className={`concurrency-btn ${settings.terminalFontSize === sz ? "active" : ""}`}
                        onClick={() => patchTerminalSettings({ terminalFontSize: sz })}
                      >
                        {sz}
                      </button>
                    ))}
                  </div>
                  <div className="concurrency-group">
                    {[1.05, 1.12, 1.22].map((lh) => (
                      <button
                        key={lh}
                        type="button"
                        className={`concurrency-btn ${Math.abs(settings.terminalLineHeight - lh) < 0.02 ? "active" : ""}`}
                        style={{ minWidth: 42 }}
                        onClick={() => patchTerminalSettings({ terminalLineHeight: lh })}
                      >
                        {lh}x
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <label className="settings-card-title" htmlFor="scrollback">终端历史缓存</label>
                <select id="scrollback" value={settings.terminalScrollback} onChange={e => patchTerminalSettings({ terminalScrollback: Number(e.target.value) })}>
                  {[2000, 5000, 10000, 30000, 50000].map(n => <option key={n} value={n}>{n} 行</option>)}
                </select>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Terminal size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">光标样式</div>
                    <div className="settings-card-desc">
                      选择终端闪烁光标的外观形态。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <div className="concurrency-group">
                    {(
                      [
                        ["block", "方块"],
                        ["underline", "下划线"],
                        ["bar", "竖线"],
                      ] as const
                    ).map(([style, label]) => (
                      <button
                        key={style}
                        type="button"
                        className={`concurrency-btn ${settings.terminalCursorStyle === style ? "active" : ""}`}
                        style={{ width: "auto", padding: "0 10px" }}
                        onClick={() => patchTerminalSettings({ terminalCursorStyle: style })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <MousePointerClick size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">选中文本自动复制</div>
                    <div className="settings-card-desc">
                      Xshell 风格：鼠标左键拖选终端内容后立即写入剪贴板。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <ToggleSwitch
                    checked={settings.terminalCopyOnSelect}
                    label="选中文本自动复制"
                    onChange={(v) => patchTerminalSettings({ terminalCopyOnSelect: v })}
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <MousePointerClick size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">右键直接复制/粘贴（跳过菜单）</div>
                    <div className="settings-card-desc">
                      开启后，右键复制选中内容，无选中内容时直接粘贴。按住 Shift 再点右键可打开终端菜单。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <ToggleSwitch
                    checked={settings.terminalRightClickPaste}
                    label="鼠标右键直接粘贴"
                    onChange={(v) => patchTerminalSettings({ terminalRightClickPaste: v })}
                  />
                </div>
              </div>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Keyboard size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">终端快捷键</div>
                    <div className="settings-card-desc">
                      无选中文本时 Ctrl+C 仍正常发送中断信号（^C）。
                    </div>
                  </div>
                </div>
                <div className="settings-shortcut-grid">
                  <div className="settings-shortcut-item">
                    <span>复制选中内容</span>
                    <kbd>Ctrl + C / Ctrl + Shift + C</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>粘贴剪贴板</span>
                    <kbd>右键 / Ctrl + V</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>恢复最近关闭的标签</span>
                    <kbd>Ctrl + Shift + T</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>搜索终端历史输出</span>
                    <kbd>Ctrl + F</kbd>
                  </div>
                  <div className="settings-shortcut-item">
                    <span>缩放 / 重置字号</span>
                    <kbd>Ctrl + 滚轮 / Ctrl + 0</kbd>
                  </div>
                </div>
              </div>
            </>
          )}

          {activeCategory === "transfer" && (
            <>
              <h2 className="settings-section-title">传输设置</h2>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <FileText size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">外部编辑器</div>
                    <div className="settings-card-desc">
                      当前：{editorPath || "系统记事本"}（远程文件保存后自动回传，编辑器退出后停止监听）
                    </div>
                  </div>
                </div>
                <div className="settings-card-right" style={{ display: "flex", gap: 8 }}>
                  {editorPath && (
                    <button type="button" className="btn btn-sm" onClick={handleResetEditor}>
                      恢复默认
                    </button>
                  )}
                  <button type="button" className="btn btn-sm" onClick={handleChooseEditor}>
                    选择程序
                  </button>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <SlidersHorizontal size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">文件夹传输与差异扫描并发数</div>
                    <div className="settings-card-desc">
                      控制 SFTP 和本地目录传输、差异扫描的最大并发数。FTP 连接按顺序处理。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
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
              </div>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-head">
                  <div className="settings-card-left">
                    <div className="settings-card-icon">
                      <ArrowLeftRight size={16} />
                    </div>
                    <div className="settings-card-info">
                      <div className="settings-card-title">文件过滤规则</div>
                      <div className="settings-card-desc">
                        传输文件夹时自动跳过匹配的文件/目录，每行一条，支持 * 通配符。
                      </div>
                    </div>
                  </div>
                  {excludeRulesText.trim() && (
                    <button
                      type="button"
                      className="btn btn-sm"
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
                  onBlur={saveRules}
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

              <div className="settings-card settings-card-stack">
                <div className="settings-card-title">排除管理</div>
                <div className="settings-card-desc">管理在文件列表中右键排除的文件和文件夹。恢复后仍会应用全局排除规则。</div>
                {!excludedGroups.length && <div className="hidden-mgr-empty">暂无手动排除项</div>}
                {excludedGroups.map(({ id, label, paths }) => (
                  <div key={JSON.stringify(id)}>
                    <div className="settings-card-head">
                      <strong>{label} ({paths.length})</strong>
                      <button className="btn btn-sm" disabled={restoring} onClick={() => restoreExcluded(id)}>
                        恢复本组全部
                      </button>
                    </div>
                    <div className="hidden-mgr-list">
                      {paths.map(path => (
                        <div className="hidden-mgr-item" key={path}>
                          <div className="hidden-mgr-info">
                            <div className="hidden-mgr-name">{path.split(/[\/]/).filter(Boolean).pop() || path}</div>
                            <div className="hidden-mgr-path" title={path}>{path}</div>
                          </div>
                          <button className="btn btn-sm" disabled={restoring} onClick={() => restoreExcluded(id, path)}>恢复</button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-head">
                  <div className="settings-card-left">
                    <div className="settings-card-icon">
                      <EyeOff size={16} />
                    </div>
                    <div className="settings-card-info">
                      <div className="settings-card-title">全局排除规则</div>
                      <div className="settings-card-desc">
                        在文件列表中自动隐藏匹配的文件/目录，每行一条，支持 * / ? 通配符。
                      </div>
                    </div>
                  </div>
                  {globalExcludeRulesText.trim() && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => updateGlobalExcludeRulesText("")}
                    >
                      清空规则
                    </button>
                  )}
                </div>
                <textarea
                  className="filter-textarea"
                  rows={6}
                  placeholder={"例如：\n__pycache__\nnode_modules\n.git\n*.log"}
                  value={globalExcludeRulesText}
                  onChange={(e) => updateGlobalExcludeRulesText(e.target.value)}
                  onBlur={saveRules}
                />
                <div className="filter-presets">
                  {COMMON_EXCLUDE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="filter-preset-chip"
                      onClick={() => addGlobalPresetRule(preset)}
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {activeCategory === "logs" && (
            <>
              <h2 className="settings-section-title">日志管理</h2>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <FileText size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">将日志信息保存为文件</div>
                    <div className="settings-card-desc">
                      按天在本地记录连接、文件操作、差异比较、云同步和异常。诊断日志不记录终端输入输出、密码或令牌。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <ToggleSwitch
                    checked={settings.logEnabled}
                    onChange={(val) => handleSaveSettings({ ...settings, logEnabled: val }, true)}
                    label="将日志信息保存为文件"
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <CalendarClock size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">日志保留天数</div>
                    <div className="settings-card-desc">
                      超出保留天数的历史日志文件将在启动时自动清理（1–365 天）。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <input
                    type="number"
                    className="settings-compact-input"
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

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <FolderOpen size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">日志文件目录</div>
                    <div className="settings-card-desc" title={logInfo?.logDir}>
                      {logInfo?.logDir ?? "加载中..."}
                      {logInfo ? `（${logInfo.fileCount} 个文件，${formatBytes(logInfo.totalBytes)}）` : ""}
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <div className="settings-btn-group">
                    <button className="btn btn-sm" onClick={() => api.openLogDir().catch(() => {})}>
                      <FolderOpen size={12} />
                      打开文件夹
                    </button>
                    <button className="btn btn-sm" onClick={refreshLogs} disabled={loadingLog}>
                      <RefreshCw size={12} className={loadingLog ? "spin" : ""} />
                      刷新
                    </button>
                    <button className="btn btn-sm" onClick={handleClearLogs}>
                      <Trash2 size={12} />
                      清空日志
                    </button>
                  </div>
                </div>
              </div>

              <div className="settings-card settings-card-stack">
                <div className="settings-card-title">最近日志预览</div>
                <pre className="log-preview settings-log-preview">
                  {logInfo?.recentLines || "暂无日志记录"}
                </pre>
              </div>
            </>
          )}

          {activeCategory === "security" && (
            <>
              <h2 className="settings-section-title">安全与锁定</h2>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <ShieldCheck size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">
                      {masterEnabled ? "主控密码已启用" : "主控密码未启用"}
                    </div>
                    <div className="settings-card-desc">
                      {masterEnabled
                        ? "启动或锁定后验证一次。已解锁时可直接连接、备份和恢复已配对的云备份。"
                        : "本地连接可以不设置主控密码。创建云备份必须启用保护，整份备份都会加密。"}
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <span className={`settings-status-pill ${masterEnabled ? "enabled" : ""}`}>
                    {masterEnabled ? "已保护" : "未开启"}
                  </span>
                </div>
              </div>

              {masterEnabled && <>
                <div className="settings-card">
                  <div className="settings-card-info">
                    <div className="settings-card-title">锁定工作区 · Ctrl+Shift+L</div>
                    <div className="settings-card-desc">隐藏工作区，保留已连接的终端和正在传输的文件。</div>
                  </div>
                  <button className="btn" onClick={() => void api.lockWorkspace()}>立即锁定</button>
                </div>
                {([["lockOnWindows", "Windows 锁屏时锁定"], ["lockOnHide", "关闭至托盘时锁定"]] as const).map(([name, label]) =>
                  <div key={name} className="settings-card">
                    <div className="settings-card-title">{label}</div>
                    <ToggleSwitch label={label} checked={settings[name]} onChange={value => patchTerminalSettings({ [name]: value })} />
                  </div>)}
                <div className="settings-card">
                  <label htmlFor="idle-lock" className="settings-card-title">主窗口闲置自动锁定</label>
                  <select id="idle-lock" value={settings.idleLockMinutes} onChange={e => patchTerminalSettings({idleLockMinutes: Number(e.target.value)})}>
                    {[0, 5, 15, 30, 60].map(n => <option key={n} value={n}>{n ? n + " 分钟" : "永不"}</option>)}
                  </select>
                </div>
                <div className="settings-card">
                  <div className="settings-card-info">
                    <div className="settings-card-title">本机恢复密钥</div>
                    <div className="settings-card-desc">忘记主控密码时用来重设密码。生成后请离线保管。</div>
                  </div>
                  <button className="btn" onClick={() => void createRecovery()}>生成恢复密钥</button>
                </div>
              </>}

              <div className="settings-card settings-card-stack">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Lock size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">
                      {masterEnabled ? "修改或取消主控密码" : "设置主控密码"}
                    </div>
                    <div className="settings-card-desc">
                      至少 8 个字符，建议使用独立长口令。修改后请重新备份，并在其他设备上恢复最新版本。
                    </div>
                  </div>
                </div>

                <div className="settings-pw-grid">
                  {masterEnabled && (
                    <div className="form-field">
                      <label>当前主控密码</label>
                      <input
                        type="password"
                        value={currentPw}
                        onChange={(e) => setCurrentPw(e.target.value)}
                        placeholder="修改或取消前请输入"
                      />
                    </div>
                  )}
                  <div className="form-field">
                    <label>{masterEnabled ? "新主控密码" : "主控密码"}</label>
                    <input
                      type="password"
                      value={newPw}
                      onChange={(e) => setNewPw(e.target.value)}
                      placeholder="至少 8 个字符"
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
                </div>

                <div className="settings-btn-group">
                  <button className="btn btn-primary" onClick={handleSetMasterPassword}>
                    {masterEnabled ? "保存修改" : "启用主控密码"}
                  </button>
                  {masterEnabled && (
                    <button className="btn" onClick={handleRemoveMasterPassword}>
                      取消主控密码
                    </button>
                  )}
                </div>
              </div>
            </>
          )}

          {activeCategory === "update" && (
            <>
              <h2 className="settings-section-title">更新</h2>

              <div className="settings-card settings-update-status">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Download size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">
                      版本状态
                    </div>
                    <div className="settings-card-desc">
                      当前版本 {updateResult || appVersion ? `v${updateResult?.currentVersion ?? appVersion}` : "—"} · 上次检查：
                      {formatDateTime(updateResult?.checkedAt || settings.lastUpdateCheck)}
                    </div>
                  </div>
                </div>
                {!checkingUpdate && (notice || updateResult) && (
                  <div className={`settings-notice ${installProgress ? "ok" : notice?.kind ?? "ok"}`} role="status">
                    {installProgress || notice?.text || (updateResult?.hasUpdate
                      ? `发现新版本 v${updateResult.latestVersion}`
                      : "已是最新版本")}
                  </div>
                )}
                <div className="settings-card-right">
                  <div className="settings-btn-group">
                    <button
                      className="btn"
                      onClick={handleCheckUpdate}
                      disabled={checkingUpdate || !!installProgress}
                    >
                      <RefreshCw size={13} className={checkingUpdate ? "spin" : ""} />
                      {checkingUpdate ? "检查中..." : "检查更新"}
                    </button>
                    {updateResult?.canInstall && (
                      <button
                        className="btn btn-primary"
                        onClick={handleInstallUpdate}
                        disabled={checkingUpdate || !!installProgress}
                      >
                        <Download size={13} />
                        {installProgress ? "更新中…" : "立即更新"}
                      </button>
                    )}
                    {updateResult?.hasUpdate && updateResult.downloadUrl && !installProgress && (
                      <button
                        className="btn"
                        onClick={() => api.openExternalUrl(updateResult.downloadUrl!).catch((e) => setNotice({ kind: "err", text: String(e) }))}
                      >
                        <ExternalLink size={13} />
                        手动下载
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Timer size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">启动时自动检查更新</div>
                    <div className="settings-card-desc">
                      按设定间隔在后台检查新版本，发现更新后在顶部工具栏提示。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <ToggleSwitch
                    checked={settings.autoCheckUpdate}
                    onChange={(val) =>
                      handleSaveSettings({ ...settings, autoCheckUpdate: val }, true)
                    }
                    label="启动时自动检查更新"
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <CalendarClock size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">检查间隔（天）</div>
                    <div className="settings-card-desc">
                      自动检查更新的时间间隔，范围 1–90 天。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right">
                  <input
                    type="number"
                    className="settings-compact-input"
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

              <div className="settings-card">
                <div className="settings-card-left">
                  <div className="settings-card-icon">
                    <Globe size={16} />
                  </div>
                  <div className="settings-card-info">
                    <div className="settings-card-title">自定义更新地址（可选）</div>
                    <div className="settings-card-desc">
                      留空时检查 ShellX 在 GitHub Releases 上发布的最新正式版。
                    </div>
                  </div>
                </div>
                <div className="settings-card-right settings-url-wrap">
                  <input
                    className="settings-url-input"
                    value={settings.updateUrl}
                    onChange={(e) => setSettings({ ...settings, updateUrl: e.target.value })}
                    onBlur={() => handleSaveSettings(settings)}
                    placeholder="默认使用 wangshuyu/shellx"
                  />
                </div>
              </div>

              {updateResult?.releaseNotes && (
                <div className="settings-card settings-card-stack">
                  <div className="settings-card-title">
                    版本说明（v{updateResult.latestVersion}）
                  </div>
                  <pre className="log-preview settings-log-preview">
                    {updateResult.releaseNotes}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}
