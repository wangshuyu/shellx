import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { RotateCw } from "lucide-react";
import { api } from "../api";
import type { ConnStatus, SessionConfig } from "../types";

interface Props {
  tabId: string;
  session: SessionConfig;
  visible: boolean;
  status: ConnStatus;
  error?: string;
  connectSeq: number;
  onStatusChange: (status: ConnStatus, error?: string) => void;
  onReconnect: () => void;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  // Initialize xterm instance once per open tab
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      theme: {
        background: "#10131a",
        foreground: "#e6ebf5",
        cursor: "#60a5fa",
        selectionBackground: "rgba(59, 130, 246, 0.35)",
      },
      scrollback: 5000,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    const dataDispose = term.onData((data) => {
      api.sshWrite(tabId, data).catch(() => {});
    });

    const observer = new ResizeObserver(() => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      fit.fit();
      api.sshResize(tabId, term.cols, term.rows).catch(() => {});
    });
    observer.observe(el);

    let unlistenOut: (() => void) | undefined;
    let unlistenClosed: (() => void) | undefined;

    listen<{ tabId: string; data: string }>("ssh:output", (event) => {
      if (event.payload.tabId !== tabId) return;
      term.write(base64ToBytes(event.payload.data));
    }).then((fn) => {
      unlistenOut = fn;
    });

    listen<{ tabId: string; reason: string }>("ssh:shell_closed", (event) => {
      if (event.payload.tabId !== tabId) return;
      term.writeln(`\r\n\x1b[33m[${event.payload.reason}]\x1b[0m`);
    }).then((fn) => {
      unlistenClosed = fn;
    });

    return () => {
      observer.disconnect();
      dataDispose.dispose();
      unlistenOut?.();
      unlistenClosed?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [tabId]);

  // Connect or reconnect when connectSeq changes
  useEffect(() => {
    let cancelled = false;
    const term = termRef.current;
    const fit = fitRef.current;

    if (term && fit) {
      fit.fit();
      term.writeln(`\x1b[36m正在连接 ${session.username}@${session.host}:${session.port} ...\x1b[0m`);
    }

    onStatusChange("connecting");

    const cols = term?.cols || 100;
    const rows = term?.rows || 30;

    api
      .sshConnect(tabId, session, cols, rows)
      .then(() => {
        if (cancelled) return;
        onStatusChange("connected");
        termRef.current?.focus();
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = String(err);
        termRef.current?.writeln(`\x1b[31m连接失败: ${msg}\x1b[0m\r\n`);
        onStatusChange("disconnected", msg);
      });

    return () => {
      cancelled = true;
    };
  }, [tabId, connectSeq]);

  // Re-fit & focus whenever switching back from SFTP to Shell
  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      if (!fitRef.current || !termRef.current) return;
      fitRef.current.fit();
      api.sshResize(tabId, termRef.current.cols, termRef.current.rows).catch(() => {});
      termRef.current.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [visible, tabId]);

  return (
    <div className="pane-slot" style={{ display: visible ? "flex" : "none" }}>
      {status === "disconnected" && (
        <div className="terminal-banner">
          <span>连接已断开{error ? `：${error}` : ""}</span>
          <button className="btn btn-primary btn-sm" onClick={onReconnect}>
            <RotateCw size={13} />
            重新连接
          </button>
        </div>
      )}
      <div className="terminal-wrap">
        <div ref={containerRef} className="terminal-host" />
      </div>
    </div>
  );
}
