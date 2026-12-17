import React from "react";

interface Props {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  splitView: boolean;
  splitDisabled?: boolean;
  onToggleSplitView: () => void;
  bottomPanelOpen: boolean;
  onToggleBottomPanel: () => void;
}

export const LayoutControls: React.FC<Props> = ({
  sidebarOpen,
  onToggleSidebar,
  splitView,
  splitDisabled = false,
  onToggleSplitView,
  bottomPanelOpen,
  onToggleBottomPanel,
}) => {
  return (
    <div className="layout-controls" role="group" aria-label="布局控制">
      <button
        type="button"
        className={`layout-icon-btn ${sidebarOpen ? "active" : ""}`}
        onClick={onToggleSidebar}
        title={sidebarOpen ? "隐藏左侧会话栏 (Alt+B)" : "显示左侧会话栏 (Alt+B)"}
        aria-pressed={sidebarOpen}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
          {sidebarOpen && (
            <path
              d="M3.5 3.5H8.5V16.5H3.5C2.67157 16.5 2 15.8284 2 15V5C2 4.17157 2.67157 3.5 3.5 3.5Z"
              fill="currentColor"
            />
          )}
          <rect
            x="2"
            y="3.5"
            width="16"
            height="13"
            rx="2.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <line
            x1="8.5"
            y1="3.5"
            x2="8.5"
            y2="16.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      </button>

      <button
        type="button"
        className={`layout-icon-btn ${splitView ? "active" : ""}`}
        onClick={onToggleSplitView}
        disabled={splitDisabled}
        title={
          splitDisabled
            ? "当前仅支持 SSH 会话分屏"
            : splitView
              ? "关闭 Shell + SFTP 同屏分栏 (Alt+3)"
              : "开启 Shell + SFTP 同屏分栏 (Alt+3)"
        }
        aria-pressed={splitView}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
          <rect
            x="2.25"
            y="3.5"
            width="6.25"
            height="13"
            rx="1.6"
            fill={splitView ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect
            x="11.5"
            y="3.5"
            width="6.25"
            height="5.25"
            rx="1.5"
            fill={splitView ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect
            x="11.5"
            y="11.25"
            width="6.25"
            height="5.25"
            rx="1.5"
            fill={splitView ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      </button>

      <button
        type="button"
        className={`layout-icon-btn ${bottomPanelOpen ? "active" : ""}`}
        onClick={onToggleBottomPanel}
        title={bottomPanelOpen ? "隐藏底部运行日志面板 (Alt+L)" : "显示底部运行日志面板 (Alt+L)"}
        aria-pressed={bottomPanelOpen}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
          {bottomPanelOpen && (
            <path
              d="M2 11.75H18V15C18 15.8284 17.3284 16.5 16.5 16.5H3.5C2.67157 16.5 2 15.8284 2 15V11.75Z"
              fill="currentColor"
            />
          )}
          <rect
            x="2"
            y="3.5"
            width="16"
            height="13"
            rx="2.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <line
            x1="2"
            y1="11.75"
            x2="18"
            y2="11.75"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      </button>
    </div>
  );
};
