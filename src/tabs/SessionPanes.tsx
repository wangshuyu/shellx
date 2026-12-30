import { lazy, memo, Suspense, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Columns2, FolderOpen, Terminal as TerminalIcon } from "lucide-react";
import { ConnectionLatency } from "../terminal/ConnectionLatency";
import type { OpenTab } from "../types";
import type { useSessionTabs } from "./useSessionTabs";
import type { useTerminalSplits } from "./useTerminalSplits";

const SftpPane = memo(lazy(() => import("../components/SftpPane").then(m => ({ default: m.SftpPane }))),
  (a, b) => !a.visible && !b.visible && a.tabId === b.tabId && a.session === b.session &&
    a.connectSeq === b.connectSeq && a.status === b.status && a.error === b.error && a.activated === b.activated);
const TerminalPane = memo(lazy(() => import("../components/TerminalPane").then(m => ({ default: m.TerminalPane }))),
  (a, b) => !a.visible && !b.visible && a.tabId === b.tabId && a.session === b.session &&
    a.connectSeq === b.connectSeq && a.status === b.status && a.error === b.error);

const DEFAULT_SPLIT_RATIO = 50;

interface Props {
  tabs: OpenTab[];
  activeTab: OpenTab | null;
  hidden: boolean;
  measure: boolean;
  connections: ReturnType<typeof useSessionTabs>;
  splits: ReturnType<typeof useTerminalSplits>;
}

export function SessionPanes({ tabs, activeTab, hidden, measure, connections, splits }: Props) {
  const { updateTabStatus, reconnectTab } = connections;
  const { splitView, switchMode, splitTerminal, unsplitTerminal, closeSplitPane,
    updateSplitRatio, updateSplitStatus, reconnectSplitPane, toggleSplitView } = splits;
  const tabBodyRef = useRef<HTMLDivElement | null>(null);
  const [splitRatio, setSplitRatio] = useState<number>(DEFAULT_SPLIT_RATIO);
  const [resizingSplit, setResizingSplit] = useState(false);

  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);

  const handleSplitResizeStart = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const container = tabBodyRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.height <= 0) return;

    stopDrag.current?.();
    const cursor = document.body.style.cursor;
    setResizingSplit(true);
    document.body.style.cursor = "row-resize";

    const onMouseMove = (ev: MouseEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setSplitRatio(Math.min(80, Math.max(20, pct)));
    };

    const onMouseUp = () => {
      stopDrag.current?.();
      setResizingSplit(false);
    };
    stopDrag.current = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("blur", onMouseUp);
      document.body.style.cursor = cursor;
      stopDrag.current = null;
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("blur", onMouseUp);
  };

  const resetSplitRatio = () => {
    setSplitRatio(DEFAULT_SPLIT_RATIO);
  };

  return <>
    {activeTab && (
      <div className="mode-bar">
        <div className="mode-switch">
          {activeTab.session.protocol !== "ftp" && (
            <button
              className={`mode-btn ${!splitView && activeTab.mode === "shell" ? "active" : ""}`}
              onClick={() => switchMode(activeTab.tabId, "shell")}
              title="切换到 SSH 终端 (Alt+1)"
            >
              <TerminalIcon size={14} />
              Shell 终端
            </button>
          )}
          <button
            className={`mode-btn ${!splitView && activeTab.mode === "sftp" ? "active" : ""}`}
            onClick={() => switchMode(activeTab.tabId, "sftp")}
            title="切换到文件管理 (Alt+2)"
          >
            <FolderOpen size={14} />
            {activeTab.session.protocol === "ftp" ? "FTP 文件" : "SFTP 文件"}
          </button>
          {activeTab.session.protocol !== "ftp" && (
            <button
              className={`mode-btn ${splitView ? "active" : ""}`}
              onClick={toggleSplitView}
              title="同时显示 Shell 与 SFTP (Alt+3)"
            >
              <Columns2 size={14} />
              分屏
            </button>
          )}
        </div>

        <div className="mode-info">
          {measure && <ConnectionLatency tab={activeTab} splitView={splitView} />}
          <span className="mode-host">
            {activeTab.session.username}@{activeTab.session.host}:{activeTab.session.port}
          </span>
        </div>
      </div>
    )}

    {tabs.length > 0 && (
      <div
        className="tab-body"
        ref={tabBodyRef}
        style={{ display: hidden ? "none" : undefined }}
      >
        {tabs.map((tab) => {
          if (tab.preparing) return null;
          const isActive = !hidden && tab.tabId === activeTab?.tabId;
          const isSplit = isActive && splitView && tab.session.protocol !== "ftp";
          const showTerminal = isActive && (isSplit || tab.mode === "shell");
          const showShellSplit = isActive && !isSplit && tab.mode === "shell" && !!tab.split;
          const showSftp = isActive && (isSplit || tab.mode === "sftp");
          return (
            <div
              key={tab.slotKey ?? tab.tabId}
              className={`pane-slot ${isActive ? "" : "hidden"} ${isSplit ? "split-mode" : ""}`}
            >
              {tab.session.protocol !== "ftp" && (
                <div
                  key="terminal"
                  className={`pane-host ${showShellSplit ? (tab.split!.stacked ? "shell-split-v" : "shell-split-h") : ""}`}
                  style={
                    isSplit
                      ? { flex: `0 0 ${splitRatio}%` }
                      : { display: showTerminal ? "flex" : "none" }
                  }
                >
                  <div
                    key={tab.tabId}
                    className="pane-host"
                    style={showShellSplit ? { flex: `0 0 ${tab.split!.ratio}%` } : undefined}
                  >
                    <Suspense fallback={null}><TerminalPane
                      tabId={tab.tabId}
                      session={tab.session}
                      visible={showTerminal}
                      status={tab.status}
                      error={tab.error}
                      connectSeq={tab.connectSeq}
                      onStatusChange={(s, err) => updateTabStatus(tab.tabId, s, err)}
                      onReconnect={() => reconnectTab(tab.tabId)}
                      splitStacked={showShellSplit ? tab.split!.stacked : undefined}
                      onSplit={(stacked) => splitTerminal(tab, stacked)}
                      onUnsplit={showShellSplit ? () => unsplitTerminal(tab.tabId) : undefined}
                      onClose={showShellSplit ? () => closeSplitPane(tab.tabId, "primary") : undefined}
                    /></Suspense>
                  </div>
                  {tab.split && (
                    <>
                      {showShellSplit && (
                        <div
                          key="shell-divider"
                          className={`sx-divider ${tab.split.stacked ? "vertical" : "horizontal"}`}
                          onDoubleClick={() => updateSplitRatio(tab.tabId, 50)}
                          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
                          onPointerMove={(e) => {
                            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                            const host = e.currentTarget.parentElement;
                            if (!host) return;
                            const r = host.getBoundingClientRect();
                            const ratio = tab.split!.stacked
                              ? (e.clientY - r.top) / r.height
                              : (e.clientX - r.left) / r.width;
                            updateSplitRatio(tab.tabId, Math.max(20, Math.min(80, ratio * 100)));
                          }}
                        />
                      )}
                      <div
                        key={tab.split.paneId}
                        className="pane-host"
                        style={showShellSplit ? { flex: "1 1 0%" } : { display: "none" }}
                      >
                        <Suspense fallback={null}><TerminalPane
                          tabId={tab.split.paneId}
                          session={tab.session}
                          visible={showShellSplit}
                          status={tab.split.status}
                          error={tab.split.error}
                          connectSeq={tab.split.connectSeq}
                          onStatusChange={(s, err) => updateSplitStatus(tab.tabId, s, err)}
                          onReconnect={() => reconnectSplitPane(tab.tabId)}
                          splitStacked={showShellSplit ? tab.split.stacked : undefined}
                          onSplit={(stacked) => splitTerminal(tab, stacked)}
                          onUnsplit={showShellSplit ? () => unsplitTerminal(tab.tabId) : undefined}
                          onClose={showShellSplit ? () => closeSplitPane(tab.tabId, "secondary") : undefined}
                        /></Suspense>
                      </div>
                    </>
                  )}
                </div>
              )}
              {isSplit && (
                <div
                  key="divider"
                  className={`pane-split-divider ${resizingSplit ? "active" : ""}`}
                  onMouseDown={handleSplitResizeStart}
                  onDoubleClick={resetSplitRatio}
                  title="拖动调整 Shell 与 SFTP 比例，双击恢复 50/50"
                />
              )}
              <div
                key="sftp"
                className="pane-host"
                style={
                  isSplit
                    ? { flex: "1 1 0%" }
                    : { display: showSftp ? "flex" : "none" }
                }
              >
                {(tab.sftpActivated || showSftp || tab.session.protocol === "ftp") && <Suspense fallback={null}><SftpPane
                  tabId={tab.tabId}
                  session={tab.session}
                  visible={showSftp}
                  activated={tab.sftpActivated}
                  status={tab.status}
                  error={tab.error}
                  connectSeq={tab.connectSeq}
                  onStatusChange={(s, err) => updateTabStatus(tab.tabId, s, err)}
                /></Suspense>}
              </div>
            </div>
          );
        })}
      </div>
    )}
  </>;
}
