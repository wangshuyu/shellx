import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, RefreshCw, ScrollText, Trash2, X } from "lucide-react";
import { api } from "../api";
import type { LogInfo } from "../types";

interface Props {
  height: number;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BottomLogPanel({ height, onClose }: Props) {
  const [logInfo, setLogInfo] = useState<LogInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const stickBottomRef = useRef(true);

  const loadLogs = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const info = await api.getLogInfo(300);
      setLogInfo(info);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadLogs(false);
    const timer = window.setInterval(() => {
      loadLogs(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [loadLogs]);

  useEffect(() => {
    const el = preRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [logInfo?.recentLines]);

  const handleScroll = () => {
    const el = preRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const handleClear = async () => {
    try {
      await api.clearLogs();
      await loadLogs(false);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <section className="bottom-log-panel" style={{ height }} aria-label="运行日志面板">
      <div className="bottom-log-header">
        <div className="bottom-log-title">
          <ScrollText size={13} />
          <span>运行日志</span>
          {logInfo && (
            <span className="bottom-log-meta">
              {logInfo.fileCount} 个文件 · {formatBytes(logInfo.totalBytes)}
            </span>
          )}
        </div>
        <div className="bottom-log-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => loadLogs(false)}
            disabled={loading}
            title="刷新日志"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => api.openLogDir().catch(console.error)}
            title="打开日志目录"
          >
            <FolderOpen size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={handleClear}
            title="清空所有日志"
          >
            <Trash2 size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title="关闭日志面板 (Alt+L)"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="bottom-log-body">
        {error ? (
          <div className="bottom-log-empty err">{error}</div>
        ) : logInfo?.recentLines?.trim() ? (
          <pre
            ref={preRef}
            className="bottom-log-pre"
            onScroll={handleScroll}
          >
            {logInfo.recentLines}
          </pre>
        ) : (
          <div className="bottom-log-empty">暂无运行日志</div>
        )}
      </div>
    </section>
  );
}
