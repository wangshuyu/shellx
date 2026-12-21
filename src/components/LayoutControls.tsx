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
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path
            d={
              sidebarOpen
                ? "M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm4 1v10h8V3H6z"
                : "M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v10h3V3H2zm4 0v10h8V3H6z"
            }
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
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path
            d={
              splitView
                ? "M2 2h4a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm8 0h4a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 7h4a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z"
                : "M2 2h4a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v10h4V3H2zm8-1h4a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v3h4V3h-4zm0 6h4a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1zm0 1v3h4v-3h-4z"
            }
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
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path
            d={
              bottomPanelOpen
                ? "M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v6h12V3H2z"
                : "M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v6h12V3H2zm0 7v3h12v-3H2z"
            }
          />
        </svg>
      </button>
    </div>
  );
};
