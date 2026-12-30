import { invoke as rawInvoke } from "@tauri-apps/api/core";

// Only emit known categories. Protocol errors may echo passwords, paths or server responses.
const categories: [RegExp, string][] = [
  [/取消|cancel|abort/i, "cancelled"],
  [/超时|timed? ?out/i, "timeout"],
  [/主机指纹|未信任|host key/i, "host_key"],
  [/权限|拒绝访问|permission denied|access denied|403 forbidden/i, "permission"],
  [/认证|登录|密码|authenticat|unauthorized/i, "auth"],
  [/握手|handshake/i, "handshake"],
  [/拒绝连接|connection refused|10061/i, "refused"],
  [/断开|未连接|连接关闭|disconnected|connection reset|broken pipe|10054/i, "disconnected"],
  [/不存在|找不到|not found|no such file/i, "missing"],
  [/已存在|冲突|already exists/i, "conflict"],
  [/空间不足|no space|disk full/i, "disk_full"],
  [/解析|invalid|无效|格式错误/i, "invalid"],
];

export function errorSummary(error: unknown): string {
  const text = (error instanceof Error ? error.message : typeof error === "string" ? error : "").slice(0, 4096);
  const stage = /^(?:(?:打开|启动|初始化) SFTP (?:通道|子系统|会话)|(?:解析|读取|写入|打开|关闭|创建|定位|删除)(?:本地|远程)(?:路径|目录|文件断点|断点文件|文件|项目)|重命名|SSH 认证|SSH 握手)(?:失败|超时)/.exec(text)?.[0];
  const category = categories.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown";
  const os = /os error (\d{1,6})\b/i.exec(text)?.[1];
  const type = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError"
    : error instanceof ReferenceError ? "ReferenceError" : error instanceof SyntaxError ? "SyntaxError" : "";
  const frames = error instanceof Error ? error.stack?.split("\n").slice(1)
    .map(line => /([\w-]+\.(?:js|tsx?)):(\d+):(\d+)\)?$/.exec(line)?.slice(1).join(":"))
    .filter(Boolean).slice(0, 4).join(",") : "";
  return [stage, category, type, os && "os=" + os, frames && "at=" + frames].filter(Boolean).join(" ");
}

export function tabRef(id: unknown) {
  return typeof id === "string" && /^tab-\d+-[a-z0-9]{1,5}$/.test(id) ? " tab=" + id.slice(-5) : "";
}

export function diagnostic(scope: "IPC" | "TRANSFER" | "COMPARE" | "UI", message: string, failed = false) {
  void rawInvoke("diagnostic_event", { scope, message, failed }).catch(() => {});
}

export function installDiagnostics() {
  window.addEventListener("error", e => {
    diagnostic("UI", `uncaught line=${e.lineno} col=${e.colno} ${errorSummary(e.error)}`, true);
  });
  window.addEventListener("unhandledrejection", e => {
    diagnostic("UI", "unhandled_rejection " + errorSummary(e.reason), true);
  });
  diagnostic("UI", "ready");
}

const quiet = new Set(["ssh_write", "ssh_resize", "read_comparison_file", "get_app_settings",
  "github_status", "github_poll_device_flow", "list_sessions", "master_password_status"]);
let sequence = 0;

export async function invoke<T>(command: string, args?: Record<string, unknown>, background = false): Promise<T> {
  if (command === "get_log_info" || command === "clear_logs") return rawInvoke<T>(command, args);
  const started = performance.now();
  const silent = background || !!args?.batch || quiet.has(command) || args?.preserveCwd === true;
  const action = command === "transfer_control" && typeof args?.action === "string" &&
    ["pause", "run", "cancel", "remove", "reset"].includes(args.action) ? "." + args.action : "";
  const job = typeof args?.transferId === "string" && /^job-[a-f0-9-]{36}$/.test(args.transferId)
    ? " job=" + args.transferId.slice(4, 12) : "";
  const label = `#${++sequence} ${command}${action}${tabRef(args?.tabId)}${job}`;
  const elapsed = () => Math.round(performance.now() - started);
  if (command.endsWith("_connect") || command.startsWith("github_") && !silent)
    diagnostic("IPC", label + " start");
  try {
    const value = await rawInvoke<T>(command, args);
    if (!silent || (elapsed() >= 3000 && !command.startsWith("ssh_")))
      diagnostic("IPC", `${label} ok ms=${elapsed()}`);
    return value;
  } catch (error) {
    diagnostic("IPC", `${label} failed ms=${elapsed()} reason=${errorSummary(error)}`, true);
    throw error;
  }
}
