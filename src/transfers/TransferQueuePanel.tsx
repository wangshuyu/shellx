import { Fragment, useEffect, useMemo, useState, type ReactNode, type Ref } from "react";
import { ChevronUp, ChevronDown, ChevronRight, Upload, Download, X, Folder, File } from "lucide-react";
import { rowHeight, summarize, transferWindow, removeTransferFile, type TransferGroup } from "../transferQueue";
import { formatSize } from "../fileRows";
import type { TransferProgress } from "../types";
import { useTransferProgress, type QueueActions } from "./useTransferProgress";

interface Props {
  ref: Ref<QueueActions>;
  tabId: string;
  visible: boolean;
  editorSaved: () => void;
  children: ReactNode;
  height: number;
  saveHeight: (height: number) => void;
  transferState: string;
  activity: string;
  retryReason?: string;
  cancelling: boolean;
  onRemove: (group: TransferGroup, file: TransferProgress) => Promise<void>;
  onError: (reason: string) => void;
}

export function TransferQueuePanel({ ref, tabId, visible, editorSaved, children, height, saveHeight,
  transferState, activity, retryReason, cancelling, onRemove, onError }: Props) {
  const { transferGroups, setTransferGroups, transferMinimized, setTransferMinimized } =
    useTransferProgress(ref, tabId, visible, editorSaved);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [drag, setDrag] = useState<{ y: number; start: number; height: number }>();
  const transferHeight = drag?.height ?? height;
  const [queueTop, setQueueTop] = useState(0);
  const queueWindows = useMemo(() => {
    let offset = rowHeight;
    return transferGroups.map(group => {
      offset += rowHeight;
      const range = transferWindow(queueTop - offset, transferHeight, group.children.length);
      if (group.isDir && expandedGroups.has(group.id)) offset += group.children.length * rowHeight;
      return range;
    });
  }, [transferGroups, queueTop, transferHeight, expandedGroups]);

  useEffect(() => {
    if (!expandedGroups.size) return;
    const live = new Set(transferGroups.map(g => g.id));
    const kept = [...expandedGroups].filter(id => live.has(id));
    if (kept.length !== expandedGroups.size) setExpandedGroups(new Set(kept));
  }, [transferGroups, expandedGroups]);

  const toggleGroupExpand = (id: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const removeFile = async (group: TransferGroup, file: TransferProgress) => {
    await onRemove(group, file);
    setTransferGroups((prev) => prev.flatMap((g) => {
      if (g.id !== group.id) return [g];
      return removeTransferFile(g, file.transferId);
    }));
  };
  const removeButton = (group: TransferGroup, file: TransferProgress) => (
    <button
      className="icon-btn transfer-remove"
      title={file.done ? "移除传输记录" : "停止并移出队列，保留源文件"}
      aria-label={`移出队列：${file.fileName}`}
      disabled={!file.done && cancelling}
      onClick={(e) => {
        e.stopPropagation();
        void removeFile(group, file).catch((err) => onError(String(err)));
      }}
    >
      <X size={13} />
    </button>
  );

  const activeCount = transferGroups.filter((g) => !g.done && !g.error).length;
  const doneCount = transferGroups.filter((g) => g.done && !g.error).length;
  const summary = [
    activeCount ? `${transferState || "进行中"} ${activeCount}` : transferState || (activity && "准备传输"),
    transferGroups.length > 0 && `已完成 ${doneCount} / 共 ${transferGroups.length}`,
    retryReason && "传输失败",
  ].filter(Boolean).join(" · ");
  return (
    <div className={`transfer-panel ${transferMinimized ? "minimized" : ""}`}>
      {!transferMinimized && (
        <div
          className={`transfer-splitter ${drag ? "active" : ""}`}
          onPointerDown={e => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ y: e.clientY, start: height, height });
          }}
          onPointerMove={e => {
            if (!drag) return;
            const next = Math.min(480, Math.max(80, Math.round(drag.start + drag.y - e.clientY)));
            if (next !== drag.height) setDrag({ ...drag, height: next });
          }}
          onPointerUp={() => {
            if (drag && drag.height !== height) saveHeight(drag.height);
            setDrag(undefined);
          }}
          onLostPointerCapture={() => setDrag(undefined)}
          onDoubleClick={() => saveHeight(190)}
          title="上下拖动调整传输面板高度，双击恢复默认高度"
        />
      )}
      <div
        className="transfer-header"
        onClick={() => setTransferMinimized((v) => !v)}
        title={transferMinimized ? "点击展开传输面板" : "点击最小化传输面板"}
      >
        <div className="transfer-header-left">
          <span className="transfer-title">传输队列</span>
          <span className="transfer-summary" title={retryReason}>
            {summary || "暂无传输任务"}
          </span>
          <div className="transfer-header-actions" title="" onClick={(e) => e.stopPropagation()}>
            {children}
          </div>
        </div>
        <div
          className="transfer-header-actions"
          onClick={(e) => e.stopPropagation()}
        >
          {doneCount > 0 && (
            <button
              className="transfer-action-btn"
              onClick={() => {
                setTransferGroups((prev) =>
                  prev.filter((g) => !g.done || Boolean(g.error)),
                );
              }}
            >
              清空已完成
            </button>
          )}
          <button
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={transferMinimized ? "展开传输面板" : "最小化传输面板"}
            onClick={() => setTransferMinimized((v) => !v)}
          >
            {transferMinimized ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>
      {!transferMinimized && (
        <div className="transfer-table-wrap" style={{ height: transferHeight }} ref={el => { if (el && el.scrollTop !== queueTop) setQueueTop(el.scrollTop); }} onScroll={e => setQueueTop(e.currentTarget.scrollTop)}>
          <table className="transfer-table">
            <thead>
              <tr>
                <th>名称</th>
                <th style={{ width: 180 }}>进度</th>
                <th style={{ width: 150 }}>大小</th>
                <th style={{ width: 88 }}>状态</th>
                <th style={{ width: 54 }}>移除</th>
              </tr>
            </thead>
            <tbody>
              {transferGroups.length === 0 ? (
                <tr>
                  <td colSpan={5} className="transfer-empty-row">
                    暂无传输任务，双击或右键传输文件/文件夹即可在此查看进度
                  </td>
                </tr>
              ) : (
                transferGroups.map((group, groupIndex) => {
                  const { first, last, before, after } = queueWindows[groupIndex];
                  const { total: totalBytes, sent: transferredBytes, finished: childDone, started, firstError } = group.summary ?? summarize(group.children);
                  const isErr = Boolean(group.error || firstError);
                  const errText = group.error ?? firstError;
                  const groupPct =
                    group.done && !isErr
                      ? 100
                      : totalBytes > 0
                        ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100))
                        : 0;
                  const statusText = errText?.includes("已取消") ? "已停止" : isErr
                    ? "失败"
                    : group.done
                      ? "已完成"
                      : transferState || (!started ? "等待中" : group.direction === "upload" ? "上传中" : "下载中");
                  const expanded = group.isDir && expandedGroups.has(group.id);

                  return (
                    <Fragment key={group.id}>
                      <tr
                        className={group.isDir ? "transfer-group-row" : ""}
                        onClick={
                          group.isDir ? () => toggleGroupExpand(group.id) : undefined
                        }
                        title={group.isDir ? "点击展开/收起子文件明细" : group.name}
                      >
                        <td>
                          <div className="transfer-name-cell">
                            {group.isDir ? (
                              <span className="transfer-chevron">
                                {expanded ? (
                                  <ChevronDown size={13} />
                                ) : (
                                  <ChevronRight size={13} />
                                )}
                              </span>
                            ) : (
                              <span className="transfer-chevron" />
                            )}
                            {group.direction === "upload" ? (
                              <Upload
                                size={12}
                                color="var(--accent)"
                                style={{ flexShrink: 0 }}
                              />
                            ) : (
                              <Download
                                size={12}
                                color="var(--success)"
                                style={{ flexShrink: 0 }}
                              />
                            )}
                            {group.isDir && (
                              <Folder
                                size={13}
                                fill="var(--folder-gold)"
                                color="var(--folder-gold)"
                                style={{ flexShrink: 0 }}
                              />
                            )}
                            <span className="sftp-name-text">{group.name}</span>
                            {group.isDir && (
                              <span className="transfer-count-badge">
                                {childDone}/{group.children.length + (group.archived?.count ?? 0)}{group.archived?.count ? " · 已归档 " + group.archived.count : ""}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="transfer-progress-cell">
                            <div className="progress-track">
                              <div
                                className={`progress-fill ${isErr ? "error" : group.done ? "done" : ""}`}
                                style={{ width: `${groupPct}%` }}
                              />
                            </div>
                            <span className="transfer-pct">{groupPct}%</span>
                          </div>
                        </td>
                        <td className="sftp-size-col">
                          {formatSize(transferredBytes, false)} /{" "}
                          {formatSize(totalBytes, false)}
                        </td>
                        <td
                          className={`transfer-status ${isErr ? "error" : group.done ? "done" : "active"}`}
                          title={errText}
                        >
                          {statusText}
                        </td>
                        <td>{!group.isDir && removeButton(group, group.children[0])}</td>
                      </tr>
                      {expanded && before > 0 && <tr aria-hidden><td colSpan={5} className="transfer-spacer" style={{ height: before }} /></tr>}
                      {expanded &&
                        group.children.slice(first, last).map((child) => {
                          const rawPct =
                            child.total > 0
                              ? Math.min(
                                  100,
                                  Math.round((child.transferred / child.total) * 100),
                                )
                              : child.done
                                ? 100
                                : 0;
                          const cPct = child.done && !child.error ? 100 : Math.min(99, rawPct);
                          const cErr = Boolean(child.error);
                          const cStatus = child.error?.includes("已取消") ? "已停止" : cErr
                            ? "失败"
                            : child.done
                              ? "已完成"
                              : transferState || (child.waiting ? "等待中" : child.direction === "upload" ? "上传中" : "下载中");
                          return (
                            <tr key={child.transferId} className="transfer-child-row">
                              <td title={child.source ?? child.fileName}>
                                <div className="transfer-child-name">
                                  <File size={12} color="#8a8a8a" style={{ flexShrink: 0 }} />
                                  <span className="sftp-name-text">{child.fileName}</span>
                                </div>
                              </td>
                              <td>
                                <div className="transfer-progress-cell">
                                  <div className="progress-track">
                                    <div
                                      className={`progress-fill ${cErr ? "error" : child.done ? "done" : ""}`}
                                      style={{ width: `${cPct}%` }}
                                    />
                                  </div>
                                  <span className="transfer-pct">{cPct}%</span>
                                </div>
                              </td>
                              <td className="sftp-size-col">
                                {formatSize(child.transferred, false)} /{" "}
                                {formatSize(child.total, false)}
                              </td>
                              <td
                                className={`transfer-status ${cErr ? "error" : child.done ? "done" : "active"}`}
                                title={child.error ?? undefined}
                              >
                                {cStatus}
                              </td>
                              <td>{removeButton(group, child)}</td>
                            </tr>
                          );
                        })}
                      {expanded && after > 0 && <tr aria-hidden><td colSpan={5} className="transfer-spacer" style={{ height: after }} /></tr>}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
