import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionConfig } from "../types";
import { recentTitle, rememberTabs, type ClosedTab, type RecentTab } from "./history";

export function useRecentTabs(sessions: SessionConfig[], enabled: boolean,
  restore: (target: ClosedTab) => Promise<boolean>) {
  const [history, setHistory] = useState<RecentTab[]>([]);
  const busy = useRef(false);
  const remember = useCallback((closed: RecentTab[], active: string | null) => {
    if (closed.length) setHistory(old => rememberTabs(old, closed, active));
  }, []);
  const entries = history.flatMap(item => {
    const title = recentTitle(item.target, sessions);
    return title ? [{ ...item, title }] : [];
  });
  const reopen = async (item = entries[0]) => {
    if (!item || !enabled || busy.current || document.documentElement.dataset.locked) return;
    busy.current = true;
    try {
      if (await restore(item.target)) setHistory(old => old.filter(entry => entry.target !== item.target));
    } finally {
      busy.current = false;
    }
  };

  const latestReopen = useRef(reopen);
  useLayoutEffect(() => { latestReopen.current = reopen; });
  useEffect(() => {
    if (!enabled) return;
    const keydown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.key.toLowerCase() !== "t") return;
      if (document.querySelector("dialog[open], .modal-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void latestReopen.current();
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [enabled]);
  return { entries, remember, reopen, clear: () => setHistory([]) };
}
