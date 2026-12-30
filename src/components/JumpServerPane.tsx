import { listen } from "@tauri-apps/api/event";
import type { Gateway, JumpSession } from "./JumpDirectory";
import type { ConnStatus } from "../types";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

// Serialize creation, layout and teardown when switching tabs quickly.
let pending = Promise.resolve();
const handlers = new Map<string, (state: string) => void>();
let listening: Promise<() => void> | undefined;

function watchStatus(label: string, handler: (state: string) => void) {
  handlers.set(label, handler);
  listening ??= listen<[string, string]>("jump-status", ({ payload: [id, state] }) => {
    handlers.get(id)?.(state);
  });
  return () => {
    handlers.delete(label);
    if (!handlers.size) {
      void listening?.then(stop => stop());
      listening = undefined;
    }
  };
}

export function JumpServerPane({ active, hidden, session, gateway, onStatusChange }: {
  gateway: Gateway;
  session?: JumpSession;
  active: boolean;
  hidden: boolean;
  onStatusChange?: (session: JumpSession, status?: ConnStatus) => void;
}) {
  const {config, origin, profile, temporary} = gateway;
  const settings = useMemo(() => ({
    origin, profile, temporary, username: config.username, autoLogin: false, apiId: gateway.apiId,
  }), [origin, profile, temporary, config.username, gateway.apiId]);
  const host = useRef<HTMLDivElement>(null);
  const blocked = useRef(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!session || !onStatusChange) return;
    const messages: Record<string, string> = {
      timeout:"页面没有发起远程连接，请检查堡垒机连接服务。",
      "socket-error":"WebSocket 连接失败，请检查 Koko 服务、证书及代理设置。",
      disconnected:"远程会话已断开。",
      empty:"已连接到网关，但尚未显示远程画面。"
    };
    const timer = settings.apiId ? setTimeout(() => {
      onStatusChange(session, "disconnected");
      setError(old => old || "连接页长时间未响应，请重试。");
    }, 50000) : undefined;
    const stop = watchStatus("jump-" + session.id, state => {
      if (state === "loading") return;
      clearTimeout(timer);
      onStatusChange(session, state === "connected" ? "connected" : state === "opening" ? "connecting" : "disconnected");
      if (settings.apiId) setError(messages[state] || "");
    });
    return () => {
      clearTimeout(timer);
      stop();
      onStatusChange(session);
    };
  }, [session, settings, retry, onStatusChange]);

  useEffect(() => {
    let revision = 0, last = "";
    function send(action: string, bounds?: number[]) {
      const version = ++revision;
      pending = pending.then(async () => {
        if (action === "show" && (blocked.current || version !== revision)) return;
        await invoke<void>("jumpserver", {action, bounds, session, gateway:settings});
      }).catch(e => {
        if (revision !== version) return;
        if (action === "show") {
          blocked.current = true;
          if (session) onStatusChange?.(session, "disconnected");
        }
        setError(String(e));
      });
    }
    const el = host.current!;
    if (!active || hidden) return;
    const layout = () => {
      const { x, y, width, height } = el.getBoundingClientRect();
      if (!width || !height) return;
      const bounds = [x, y, width, height].map(n => Math.round(n * devicePixelRatio));
      if (bounds.join() === last) return;
      last = bounds.join();
      send("show", bounds);
    };
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    window.addEventListener("resize", layout);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", layout);
      send("hide");
    };
  }, [active, hidden, session, settings, retry, onStatusChange]);

  useEffect(() => () => {
    pending = pending.then(() => invoke<void>("jumpserver", { action: "close", session, gateway: settings })).catch(console.error);
  }, [session, settings, retry]);

  return (
    <div style={{ display: active ? "flex" : "none", flexDirection: "column", flex: 1 }}>
      {error && <div role="alert" style={{padding:16}}>{error} <button className="btn" onClick={()=>{
        blocked.current=false;
        setError("");
        setRetry(n=>n+1);
      }}>重试</button></div>}
      <div ref={host} style={{ flex: 1 }} />
    </div>
  );
}
