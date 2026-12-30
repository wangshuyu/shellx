import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { listen } from "@tauri-apps/api/event";
import { applyProgress, finishGroup, indexGroup, type TransferGroup, type FileProgress } from "../transferQueue";
import type { TransferProgress } from "../types";

const progressHandlers = new Map<string, (payload: TransferProgress) => void>();
let progressListener: Promise<() => void> | undefined;

function watchProgress(tabId: string, handler: (payload: TransferProgress) => void) {
  progressHandlers.set(tabId, handler);
  progressListener ??= listen<TransferProgress>("sftp:progress", ({ payload }) => {
    progressHandlers.get(payload.tabId)?.(payload);
  });
  return () => {
    if (progressHandlers.get(tabId) !== handler) return;
    progressHandlers.delete(tabId);
    if (progressHandlers.size) return;
    const listener = progressListener;
    void listener?.then(stop => {
      // StrictMode can subscribe again before the listener is ready.
      if (progressHandlers.size || listener !== progressListener) return;
      progressListener = undefined;
      stop();
    });
  };
}

export type QueueActions = {
  begin: (batch: TransferGroup) => void;
  complete: (id: string, error?: string) => void;
  finish: (id: string, error?: string) => void;
};

export function useTransferProgress(ref: Ref<QueueActions>, tabId: string, visible: boolean, editorSaved: () => void) {
  const [transferGroups, setTransferGroups] = useState<TransferGroup[]>([]);
  const [transferMinimized, setTransferMinimized] = useState(true);
  const onEditorSaved = useRef(editorSaved);
  useLayoutEffect(() => { onEditorSaved.current = editorSaved; }, [editorSaved]);
  const patches = useRef(new Map<string, Partial<FileProgress>>());
  const flushTimer = useRef<number | undefined>(undefined);
  const flushProgress = useCallback(() => {
    clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    if (!patches.current.size) return;
    const pending = patches.current;
    patches.current = new Map();
    setTransferGroups(groups => groups.map(group => applyProgress(group, pending)));
  }, []);
  const progressVisible = useRef(false);
  progressVisible.current = visible && !transferMinimized;
  const updateFile = useCallback((id: string, patch: Partial<FileProgress>) => {
    const previous = patches.current.get(id);
    if (previous?.transferred !== undefined && patch.transferred !== undefined && patch.transferred < previous.transferred) return;
    patches.current.set(id, { ...previous, ...patch });
    flushTimer.current ??= window.setTimeout(flushProgress, progressVisible.current && !document.hidden ? 100 : 500);
  }, [flushProgress]);
  useEffect(() => () => clearTimeout(flushTimer.current), []);
  useEffect(() => {
    return watchProgress(tabId, payload => {
      if (payload.transferId.startsWith("job-")) {
        // The worker marks completion after any replacement and cleanup finish.
        updateFile(payload.transferId, { transferred: payload.transferred, total: payload.total });
        return;
      }
      if (payload.done) onEditorSaved.current();
      const item: TransferGroup = {
        id: payload.transferId, name: payload.fileName, isDir: false, direction: payload.direction,
        done: payload.done, error: payload.error, children: [payload],
      };
      setTransferGroups((prev) => [item, ...prev.filter((g) => g.id !== item.id)].filter((g, i) => i < 50 || !g.done));
    });
  }, [tabId, updateFile]);


  useImperativeHandle(ref, () => ({
    begin(batch) {
      const group = indexGroup(batch);
      setTransferMinimized(false);
      setTransferGroups(prev => [group, ...prev].filter((g, i) => i < 50 || !g.done));
    },
    complete(id, error) { updateFile(id, { done: true, error }); },
    finish(id, error) {
      flushProgress();
      setTransferGroups(prev => prev.map(g => g.id === id ? finishGroup(g, error) : g));
    },
  }), [flushProgress, updateFile]);

  return { transferGroups, setTransferGroups, transferMinimized, setTransferMinimized };
}
