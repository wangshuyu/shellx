import { listen } from "@tauri-apps/api/event";
import type { Gateway, JumpSession } from "./JumpDirectory";
import type { ConnStatus } from "../types";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

// Serialize creation, layout and teardown when switching tabs quickly.
let pending = Promise.resolve();

export function JumpServerPane({ active, hidden, session, gateway, onStatusChange }: {
  gateway: Gateway;
  session?: JumpSession;
  active: boolean;
  hidden: boolean;
  onStatusChange?: (session: JumpSession, status?: ConnStatus) => void;
}) {
  const {config, origin, profile, temporary} = gateway;
  const settings = {origin, profile, temporary, username:config.username, autoLogin:false, apiId:gateway.apiId};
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
    const timer = gateway.apiId ? setTimeout(() => {
      onStatusChange(session, "disconnected");
      setError(old => old || "连接页长时间未响应，请重试。");
    }, 50000) : undefined;
    const stop = listen<[string,string]>("jump-status", ({payload:[label,state]}) => {
      if (label !== "jump-" + session.id || state === "loading") return;
      clearTimeout(timer);
      onStatusChange(session, state === "connected" ? "connected" : state === "opening" ? "connecting" : "disconnected");
      if (gateway.apiId) setError(messages[state] || "");
    });
    return () => {
      clearTimeout(timer);
      void stop.then(fn=>fn());
      onStatusChange(session);
    };
  }, [session, gateway, retry, onStatusChange]);

  useEffect(() => {
    function send(action: string, bounds?: number[]) {
      pending = pending.then(async () => {
        if (action === "show" && blocked.current) return;
        await invoke<void>("jumpserver", {action, bounds, session, gateway:settings});
      }).catch(e => {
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
      if (width && height) send("show", [x, y, width, height].map(n => Math.round(n * devicePixelRatio)));
    };
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    window.addEventListener("resize", layout);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", layout);
      send("hide");
    };
  }, [active, hidden, session, gateway, retry, onStatusChange]);

  useEffect(() => () => {
    pending = pending.then(() => invoke<void>("jumpserver", { action: "close", session, gateway: settings })).catch(console.error);
  }, [session, gateway, retry]);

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
