import { terminalOutput } from "../terminalOutput";
import { reuseNoticeFilter } from "../jumpDirect";
import { QuickCommandMenu, pasteSafe, highlightOutput } from "./TerminalTools";
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Check, ClipboardPaste, Columns2, Copy, Eraser, Highlighter, CheckSquare, ChevronDown, ChevronUp, RotateCw, Rows2, Search, Square, X } from "lucide-react";
import { api } from "../api";
import { getTerminalTheme, TERMINAL_FONT_FAMILY } from "../terminalThemes";
import type { AppSettings, ConnStatus, SessionConfig } from "../types";

interface Props {
  tabId: string;
  session: SessionConfig;
  visible: boolean;
  status: ConnStatus;
  error?: string;
  connectSeq: number;
  onStatusChange: (status: ConnStatus, error?: string) => void;
  onReconnect: () => void;
  splitStacked?: boolean;
  onSplit?: (stacked: boolean) => void;
  onUnsplit?: () => void;
  onClose?: () => void;
}

interface TermPrefs {
  scrollback: number;
  themeId: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: "block" | "underline" | "bar";
  copyOnSelect: boolean;
  rightClickPaste: boolean;
}

const DEFAULT_PREFS: TermPrefs = {
  scrollback: 10000,
  themeId: "xshell-dark",
  fontSize: 14,
  lineHeight: 1.12,
  cursorStyle: "block",
  copyOnSelect: true,
  rightClickPaste: false,
};

function prefsFromSettings(cfg: AppSettings): TermPrefs {
  return {
    scrollback: cfg.terminalScrollback || DEFAULT_PREFS.scrollback,
    themeId: cfg.terminalTheme || DEFAULT_PREFS.themeId,
    fontSize: cfg.terminalFontSize || DEFAULT_PREFS.fontSize,
    lineHeight: cfg.terminalLineHeight || DEFAULT_PREFS.lineHeight,
    cursorStyle: cfg.terminalCursorStyle || DEFAULT_PREFS.cursorStyle,
    copyOnSelect: cfg.terminalCopyOnSelect ?? DEFAULT_PREFS.copyOnSelect,
    rightClickPaste: cfg.terminalRightClickPaste ?? DEFAULT_PREFS.rightClickPaste,
  };
}


export function TerminalPane({
  tabId,
  session,
  visible,
  status,
  error,
  connectSeq,
  onStatusChange,
  onReconnect,
  splitStacked,
  onSplit,
  onUnsplit,
  onClose,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const loginFilter = useRef<ReturnType<typeof reuseNoticeFilter> | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const flushOutput = useRef<(() => void) | undefined>(undefined);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const prefsRef = useRef<TermPrefs>(DEFAULT_PREFS);
  const toastTimerRef = useRef<number | null>(null);

  const [prefsReady, setPrefsReady] = useState(false);
  const [prefs, setPrefs] = useState<TermPrefs>(DEFAULT_PREFS);
  const [toast, setToast] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 950);
  }, []);

  const persistFontSize = useCallback((nextSize: number) => {
    const clamped = Math.min(28, Math.max(10, Math.round(nextSize)));
    if (clamped === prefsRef.current.fontSize) return;
    const nextPrefs = { ...prefsRef.current, fontSize: clamped };
    prefsRef.current = nextPrefs;
    setPrefs(nextPrefs);
    showToast(`字号 ${clamped}px`);
    api
      .patchAppSettings({ terminalFontSize: clamped })
      .then((saved) => {
        window.dispatchEvent(new CustomEvent("shellx:settings-changed", { detail: saved }));
      })
      .catch(() => {});
  }, [showToast]);

  // Load initial terminal preferences & subscribe to live settings updates
  useEffect(() => {
    let active = true;
    api
      .getAppSettings()
      .then((cfg) => {
        if (!active) return;
        const next = prefsFromSettings(cfg);
        prefsRef.current = next;
        setPrefs(next);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setPrefsReady(true);
      });

    const onSettingsChanged = (e: Event) => {
      const cfg = (e as CustomEvent<AppSettings>).detail;
      if (!cfg) return;
      const next = prefsFromSettings(cfg);
      if ((Object.keys(next) as (keyof TermPrefs)[]).every(k => next[k] === prefsRef.current[k])) return;
      prefsRef.current = next;
      setPrefs(next);
    };
    window.addEventListener("shellx:settings-changed", onSettingsChanged);
    return () => {
      active = false;
      window.removeEventListener("shellx:settings-changed", onSettingsChanged);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Apply preference updates live to the running xterm instance
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term) return;
    const preset = getTerminalTheme(prefs.themeId);
    const { cols, rows } = term;
    if (term.options.scrollback !== prefs.scrollback) term.options.scrollback = prefs.scrollback;
    term.options.theme = preset.theme;
    term.options.fontSize = prefs.fontSize;
    term.options.lineHeight = prefs.lineHeight;
    term.options.cursorStyle = prefs.cursorStyle;
    if (fit && containerRef.current?.offsetWidth && containerRef.current?.offsetHeight) {
      fit.fit();
      if (cols !== term.cols || rows !== term.rows) api.sshResize(tabId, term.cols, term.rows).catch(() => {});
    }
  }, [prefs, tabId]);

  // Initialize xterm instance once per open tab
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Measure the PTY with the saved font metrics before starting SSH.
    if (!prefsReady) return;
    const initial = prefsRef.current;
    const preset = getTerminalTheme(initial.themeId);

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: initial.cursorStyle,
      fontSize: initial.fontSize,
      lineHeight: initial.lineHeight,
      fontWeight: "400",
      fontWeightBold: "600",
      fontFamily: TERMINAL_FONT_FAMILY,
      theme: preset.theme,
      scrollback: initial.scrollback,
      smoothScrollDuration: 80,
      rightClickSelectsWord: false,
      allowProposedApi: true,
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(el);
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const copySelection = () => {
      const text = term.getSelection();
      if (!text) return false;
      navigator.clipboard
        .writeText(text)
        .then(() => showToast("已复制"))
        .catch(() => {});
      return true;
    };

    const pasteClipboard = () => {
      navigator.clipboard
        .readText()
        .then((text) => {
          void pasteSafe(term,text);
        })
        .catch(() => {});
    };

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // Leave workspace shortcuts to App instead of sending them to the server.
      if (e.key === "F5" || (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^[123obl]$/i.test(e.key))) return false;
      const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      if (!ctrl) return true;

      const key = e.key.toLowerCase();
      if (e.shiftKey && key === "c") {
        copySelection();
        return false;
      }
      if (e.shiftKey && key === "v") {
        e.preventDefault();
        pasteClipboard();
        return false;
      }
      if (!e.shiftKey && key === "c" && term.hasSelection()) {
        copySelection();
        term.clearSelection();
        return false;
      }
      if (!e.shiftKey && key === "v") {
        e.preventDefault();
        pasteClipboard();
        return false;
      }
      if (!e.shiftKey && key === "f") {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return false;
      }
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        persistFontSize(prefsRef.current.fontSize + 1);
        return false;
      }
      if (e.key === "-") {
        e.preventDefault();
        persistFontSize(prefsRef.current.fontSize - 1);
        return false;
      }
      if (e.key === "0") {
        e.preventDefault();
        persistFontSize(DEFAULT_PREFS.fontSize);
        return false;
      }
      return true;
    });

    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0 || !prefsRef.current.copyOnSelect) return;
      if (term.hasSelection()) {
        copySelection();
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (prefsRef.current.rightClickPaste && !e.shiftKey) {
        if (term.hasSelection()) {
          copySelection();
          term.clearSelection();
        } else {
          pasteClipboard();
        }
        return;
      }
      const x = Math.min(e.clientX, Math.max(8, window.innerWidth - 180));
      const y = e.clientY;
      setCtxMenu({ x, y, hasSelection: term.hasSelection() });
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      persistFontSize(prefsRef.current.fontSize + (e.deltaY < 0 ? 1 : -1));
    };

    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      void pasteSafe(term, e.clipboardData?.getData("text/plain") ?? "");
    };
    el.addEventListener("paste", onPaste, true);
    el.addEventListener("mouseup", onMouseUp);
    el.addEventListener("contextmenu", onContextMenu);
    el.addEventListener("wheel", onWheel, { passive: false });

    const dataDispose = term.onData((data) => {
      api.sshWrite(tabId, data).catch(() => {});
    });

    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (resizeFrame || !el.offsetWidth || !el.offsetHeight) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        if (!el.offsetWidth || !el.offsetHeight) return;
        const { cols, rows } = term;
        fit.fit();
        if (cols !== term.cols || rows !== term.rows) {
          api.sshResize(tabId, term.cols, term.rows).catch(() => {});
        }
      });
    });
    observer.observe(el);

    return () => {
      el.removeEventListener("paste",onPaste,true);
      el.removeEventListener("mouseup", onMouseUp);
      el.removeEventListener("contextmenu", onContextMenu);
      el.removeEventListener("wheel", onWheel);
      observer.disconnect();
      dataDispose.dispose();
      cancelAnimationFrame(resizeFrame);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, [tabId, persistFontSize, showToast, prefsReady]);

  const [reconnecting, setReconnecting] = useState(false);
  const [highlight, setHighlight] = useState(false);
  useEffect(() => {
    if (prefsReady && visible && highlight && termRef.current) return highlightOutput(termRef.current);
  }, [highlight, visible, prefsReady]);
  // Connect or reconnect when connectSeq changes
  useEffect(() => {
    if (!prefsReady) return;
    let cancelled = false;
    loginFilter.current = session.jumpDirect ? reuseNoticeFilter() : null;
    const term = termRef.current;
    const fit = fitRef.current;

    if (term && fit) {
      fit.fit();
      term.writeln(`\x1b[36m正在连接 ${session.username}@${session.host}:${session.port} ...\x1b[0m`);
    }

    setReconnecting(false);
    onStatusChange("connecting");

    const cols = term?.cols || 100;
    const rows = term?.rows || 30;

    let ended = false;
    const stream = terminalOutput((bytes, done) => {
      const output = loginFilter.current?.push(bytes) ?? bytes;
      if (term && output.length) term.write(output, done);
      else done();
    }, () => visibleRef.current && !document.hidden && !document.documentElement.dataset.locked, reason => {
      const tail = loginFilter.current?.flush();
      if (tail?.length) term?.write(tail);
      setReconnecting(false);
      if (!reason.includes("SFTP 仍可用")) {
        ended = true;
        onStatusChange("disconnected", reason);
      }
      term?.writeln(`\r\n\x1b[33m[${reason}]\x1b[0m`);
    }, active => {
      if (active) loginFilter.current = session.jumpDirect ? reuseNoticeFilter() : null;
      setReconnecting(active);
    });
    flushOutput.current = stream.flush;
    Promise.resolve().then(() => cancelled ? undefined : api.sshConnect(tabId, session, cols, rows, stream.receive))
      .then(() => {
        if (cancelled || ended) return;
        // Resize events during authentication can precede backend registration.
        if (term && (term.cols !== cols || term.rows !== rows)) {
          api.sshResize(tabId, term.cols, term.rows).catch(() => {});
        }
        onStatusChange("connected");
        if (visibleRef.current) termRef.current?.focus();
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = String(err);
        termRef.current?.writeln(`\x1b[31m连接失败: ${msg}\x1b[0m\r\n`);
        onStatusChange("disconnected", msg);
      });

    return () => {
      cancelled = true;
      stream.dispose();
      flushOutput.current = undefined;
    };
  }, [tabId, connectSeq, prefsReady]);

  // Re-fit & focus whenever switching back from SFTP to Shell
  useEffect(() => {
    if (!visible || !prefsReady) return;
    flushOutput.current?.();
    const id = requestAnimationFrame(() => {
      if (!fitRef.current || !termRef.current) return;
      fitRef.current.fit();
      api.sshResize(tabId, termRef.current.cols, termRef.current.rows).catch(() => {});
      termRef.current.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [visible, tabId, prefsReady]);

  const runSearch = useCallback(
    (direction: "next" | "prev", queryOverride?: string, caseOverride?: boolean) => {
      const q = queryOverride ?? searchQuery;
      const cs = caseOverride ?? caseSensitive;
      if (!q) {
        searchRef.current?.clearDecorations();
        return;
      }
      const opts = { caseSensitive: cs, incremental: false };
      if (direction === "next") {
        searchRef.current?.findNext(q, opts);
      } else {
        searchRef.current?.findPrevious(q, opts);
      }
    },
    [searchQuery, caseSensitive],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  }, []);

  // Close context menu on outside click or Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ctxMenu]);

  const handleCtxCopy = () => {
    const term = termRef.current;
    const text = term?.getSelection();
    setCtxMenu(null);
    if (text) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast("已复制"))
        .catch(() => {});
      term?.clearSelection();
    }
    term?.focus();
  };

  const handleCtxPaste = () => {
    const term = termRef.current;
    setCtxMenu(null);
    navigator.clipboard
      .readText()
      .then((text) => {
        if(term) void pasteSafe(term,text);
      })
      .catch(() => {});
    term?.focus();
  };

  const handleCtxSelectAll = () => {
    setCtxMenu(null);
    termRef.current?.selectAll();
    termRef.current?.focus();
  };

  const handleCtxSearch = () => {
    setCtxMenu(null);
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };

  const handleCtxClear = () => {
    setCtxMenu(null);
    termRef.current?.clear();
    termRef.current?.focus();
  };

  const activePreset = getTerminalTheme(prefs.themeId);

  const menuHeight = onClose ? 430 : onSplit ? 365 : 290;
  const menuTop = Math.min(ctxMenu?.y ?? 0, Math.max(8, window.innerHeight - menuHeight));
  return (
    <div className="pane-slot" style={{ display: visible ? "flex" : "none" }}>
      {splitStacked !== undefined && (
        <div className="split-session-label" title={session.name}>
          {session.username}@{session.host}:{session.port}
        </div>
      )}
      {reconnecting && (
        <div className="terminal-banner">
          正在自动重连
          <button
            className="btn btn-sm"
            onClick={async () => {
              await api.sshDisconnect(tabId);
              setReconnecting(false);
              onStatusChange("disconnected", "已取消重连");
            }}
          >
            取消重连
          </button>
        </div>
      )}
      {status === "disconnected" && (
        <div className="terminal-banner">
          <span>连接已断开{error ? `：${error}` : ""}</span>
          <button className="btn btn-primary btn-sm" onClick={onReconnect}>
            <RotateCw size={12} />
            重新连接
          </button>
        </div>
      )}
      <div
        className={`terminal-wrap ${activePreset.light ? "terminal-light" : ""}`}
        style={{ background: activePreset.theme.background }}
      >
        {searchOpen && (
          <div className="terminal-search-bar">
            <Search size={13} className="terminal-search-icon" />
            <input
              ref={searchInputRef}
              className="terminal-search-input"
              placeholder="搜索终端输出..."
              value={searchQuery}
              onChange={(e) => {
                const val = e.target.value;
                setSearchQuery(val);
                runSearch("next", val);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  runSearch(e.shiftKey ? "prev" : "next");
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearch();
                }
              }}
            />
            <button
              type="button"
              className={`terminal-search-btn ${caseSensitive ? "active" : ""}`}
              title="区分大小写"
              onClick={() => {
                const next = !caseSensitive;
                setCaseSensitive(next);
                runSearch("next", undefined, next);
              }}
            >
              Aa
            </button>
            <button
              type="button"
              className="terminal-search-btn"
              title="上一个 (Shift+Enter)"
              onClick={() => runSearch("prev")}
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="terminal-search-btn"
              title="下一个 (Enter)"
              onClick={() => runSearch("next")}
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="terminal-search-btn"
              title="关闭 (Esc)"
              onClick={closeSearch}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {toast && <div className="terminal-toast">{toast}</div>}
        {ctxMenu && (
          <div
            className="ctx-menu"
            style={{
              left: ctxMenu.x,
              top: menuTop,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              className="ctx-item"
              disabled={!ctxMenu.hasSelection}
              onClick={handleCtxCopy}
            >
              <Copy size={13} />
              <span>复制</span>
              <span className="ctx-shortcut">Ctrl+C</span>
            </button>
            <button type="button" className="ctx-item" onClick={handleCtxPaste}>
              <ClipboardPaste size={13} />
              <span>粘贴</span>
              <span className="ctx-shortcut">Ctrl+V</span>
            </button>
            <div className="ctx-sep" />
            <QuickCommandMenu
              tabId={tabId}
              sessionId={session.id}
              term={() => termRef.current}
              onDismiss={() => setCtxMenu(null)}
              x={ctxMenu.x}
              y={menuTop}
            />
            <div className="ctx-sep" />
            <button type="button" className="ctx-item" onClick={handleCtxSelectAll}>
              <CheckSquare size={13} />
              <span>全选</span>
            </button>
            <button type="button" className="ctx-item" onClick={handleCtxSearch}>
              <Search size={13} />
              <span>查找</span>
              <span className="ctx-shortcut">Ctrl+F</span>
            </button>
            <div className="ctx-sep" />
            <button
              type="button"
              className="ctx-item"
              aria-pressed={highlight}
              onClick={() => {
                setHighlight((v) => !v);
                setCtxMenu(null);
                termRef.current?.focus();
              }}
            >
              <Highlighter size={13} />
              <span>日志高亮</span>
              {highlight && <Check className="ctx-shortcut" size={13} />}
            </button>
            <button type="button" className="ctx-item" onClick={handleCtxClear}>
              <Eraser size={13} />
              <span>清屏</span>
            </button>
            {onSplit && (
              <>
                <div className="ctx-sep" />
                {splitStacked !== undefined ? (
                  <>
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        onSplit(!splitStacked);
                      }}
                    >
                      {splitStacked ? <Columns2 size={13} /> : <Rows2 size={13} />}
                      <span>{splitStacked ? "切换为左右分屏" : "切换为上下分屏"}</span>
                    </button>
                    {onUnsplit && (
                      <button
                        type="button"
                        className="ctx-item"
                        onClick={() => {
                          setCtxMenu(null);
                          onUnsplit();
                        }}
                      >
                        <Square size={13} />
                        <span>取消分屏</span>
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        onSplit(false);
                      }}
                    >
                      <Columns2 size={13} />
                      <span>左右分屏</span>
                    </button>
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        onSplit(true);
                      }}
                    >
                      <Rows2 size={13} />
                      <span>上下分屏</span>
                    </button>
                  </>
                )}
              </>
            )}
            {onClose && (
              <>
                <div className="ctx-sep" />
                <button
                  type="button"
                  className="ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    onClose();
                  }}
                >
                  <X size={13} />
                  <span>关闭当前窗格</span>
                </button>
              </>
            )}
          </div>
        )}
        <div className="terminal-host" ref={containerRef} />
      </div>
    </div>
  );
}
