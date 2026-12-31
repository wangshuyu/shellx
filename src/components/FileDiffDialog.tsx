import { useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, Columns2, X } from "lucide-react";
import { api } from "../api";
import { diagnostic, tabRef } from "../diagnostics";
import { buildTextDiff, type DiffRow } from "../textDiff";
import type { FileEntry } from "../types";
import "./FileDiffDialog.css";

export interface DiffSource {
  entry: FileEntry;
  protocol: "local" | "sftp" | "ftp";
}

interface Props {
  tabId: string;
  sources: [DiffSource, DiffSource];
  onTransfer: (from: 0 | 1) => Promise<void>;
  onClose: () => void;
}

function readPair(tabId: string, sources: Props["sources"], expectedSize?: number) {
  return Promise.all(sources.map(({ protocol, entry }) =>
    api.readComparisonFile(tabId, protocol, entry.path, expectedSize ?? entry.size, true)
  ));
}

function endingLabel(ending: string) {
  return ending === "\r\n" ? "CRLF" : ending === "\n" ? "LF" : ending === "\r" ? "CR" : "无换行";
}

function Cell({ row, side }: { row: DiffRow; side: "left" | "right" }) {
  const line = row[side];
  if (!line) return <div className="diff-cell gap" />;
  const showEnding = row.left && row.right && row.left.ending !== row.right.ending;
  return (
    <div className={`diff-cell ${side}`}>
      <span className="diff-number">{line.number}</span>
      <code>
        {row.parts ? row.parts.map((part, i) => {
          if (side === "left" ? part.added : part.removed) return null;
          return part.added || part.removed ? <mark key={i}>{part.value}</mark> : part.value;
        }) : line.body}
        {showEnding && <small>{endingLabel(line.ending)}</small>}
      </code>
    </div>
  );
}

export function FileDiffDialog({ tabId, sources, onTransfer, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<string[]>([]);
  const [sending, setSending] = useState<0 | 1 | null>(null);
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<ReturnType<typeof buildTextDiff>>();
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(0);
  const total = result?.groups.length ?? 0;
  const selected = result?.groups[current];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    let cancelled = false;
    const load = async () => {
      try {
        const texts = await readPair(tabId, sources);
        if (cancelled) return;
        preview.current = texts;
        setResult(buildTextDiff(texts[0], texts[1]));
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    return () => {
      cancelled = true;
      element.close();
    };
  }, [tabId, sources]);

  useEffect(() => {
    dialog.current?.querySelector(".diff-row.current")?.scrollIntoView({ block: "center" });
  }, [selected]);

  const ftpPair = sources.every((source) => source.protocol === "ftp");
  const transfer = async (from: 0 | 1) => {
    if (sending !== null || !total || ftpPair) return;
    const target = sources[1 - from].entry;
    const direction = from === 0 ? "左侧 → 右侧" : "右侧 → 左侧";
    setSending(from);
    setNotice("");
    let copied = false;
    try {
      const confirmed = await ask(`${direction}\n\n将完整覆盖以下文件，无法撤销。\n${target.path}`, {
        title: "确认传输", kind: "warning", okLabel: "覆盖并传输", cancelLabel: "取消",
      });
      if (!confirmed || !dialog.current?.open) return;
      const start = performance.now();
      const latest = await readPair(tabId, sources);
      const checked = performance.now();
      if (!dialog.current?.open) return;
      if (latest.some((text, i) => text !== preview.current[i])) {
        setResult(undefined);
        setError("文件已发生变化，未执行覆盖。请刷新列表后重新打开对比。");
        return;
      }
      await onTransfer(from);
      copied = true;
      const transferred = performance.now();
      const [left, right] = await readPair(tabId, sources, sources[from].entry.size);
      const verified = performance.now();
      diagnostic("TRANSFER", `diff${tabRef(tabId)} from=${from} checkMs=${Math.round(checked - start)} transferMs=${Math.round(transferred - checked)} verifyMs=${Math.round(verified - transferred)} ms=${Math.round(verified - start)}`);
      setCurrent(0);
      setResult(buildTextDiff(left, right));
      setNotice(left === right ? `${direction} 传输完成` : "传输后文件仍有差异，请重新打开对比");
    } catch (e) {
      setResult(undefined);
      setError(`${copied ? "文件已传输，重新校验失败" : "未能完成传输"}：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSending(null);
    }
  };

  return (
    <dialog ref={dialog} className="file-diff" aria-label="文件内容对比"
      onCancel={(event) => sending !== null ? event.preventDefault() : onClose()}
      onKeyDown={(event) => {
        if (event.key === "F7" && total) {
          event.preventDefault();
          setCurrent((current + (event.shiftKey ? -1 : 1) + total) % total);
        }
      }}>
      <header>
        <Columns2 size={17} />
        <strong>{sources[0].entry.name}</strong>
        <span>只读预览</span>
        <span className="diff-count" aria-live="polite">
          {notice && `${notice} · `}
          {result && (total ? `第 ${current + 1} / ${total} 处差异` : "内容一致")}
        </span>
        <button disabled={!total} title="上一处 (Shift + F7)" onClick={() => setCurrent((current + total - 1) % total)}>
          <ChevronUp size={15} /> 上一处
        </button>
        <button disabled={!total} title="下一处 (F7)" onClick={() => setCurrent((current + 1) % total)}>
          <ChevronDown size={15} /> 下一处
        </button>
        <button disabled={sending !== null} title="关闭 (Esc)" aria-label="关闭" onClick={onClose}><X size={17} /></button>
      </header>
      <div className="diff-sources">
        {sources.map(({ entry, protocol }, i) => (
          <div key={i} title={entry.path}>
            <b>{i ? "B" : "A"} · {protocol === "local" ? "本地" : protocol.toUpperCase()}</b>
            <span>{entry.path}</span>
            <button
              className="diff-transfer"
              disabled={!total || sending !== null || ftpPair || !!notice}
              title={ftpPair ? "FTP 暂不支持远程到远程传输" : i ? "用右侧文件覆盖左侧文件" : "用左侧文件覆盖右侧文件"}
              onClick={() => void transfer(i === 0 ? 0 : 1)}
            >
              {i === 1 && <ArrowLeft size={14} />}
              {sending === i ? "传输中…" : i ? "传到左侧" : "传到右侧"}
              {i === 0 && <ArrowRight size={14} />}
            </button>
          </div>
        ))}
      </div>
      <div className="diff-body" tabIndex={0}>
        {!result?.rows.length && (
          <div className="diff-message">{error || (result ? "两侧均为空文件" : "正在读取两侧文件…")}</div>
        )}
        {result?.rows.map((row, i) => (
          <div className={`diff-row${row.changed ? " changed" : ""}${i === selected ? " current" : ""}`} key={i}>
            <Cell row={row} side="left" />
            <Cell row={row} side="right" />
          </div>
        ))}
      </div>
    </dialog>
  );
}
