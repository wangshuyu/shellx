import { useEffect, useState } from "react";
import { Activity } from "lucide-react";
import { api } from "../api";
import type { OpenTab } from "../types";
import { latencyLabel, measureLatency } from "./latency";
import "./latency.css";

function Reading({ id, label }: { id: string; label: string }) {
  const [ms, setMs] = useState<number | null>();
  useEffect(() => measureLatency(() => api.sshLatency(id), setMs), [id]);
  const value = latencyLabel(ms);
  const title = ms === null ? "暂时无法获取 SSH 往返延迟" : "SSH 往返延迟，每 10 秒更新";
  return <span className="ssh-latency" aria-label={label + "连接延迟 " + value} title={title}>
    <Activity size={13} aria-hidden />
    {label}{value}
  </span>;
}

export function ConnectionLatency({ tab, splitView }: { tab: OpenTab; splitView: boolean }) {
  if (tab.session.protocol !== "ssh") return null;
  const split = !splitView && tab.mode === "shell" && tab.split;
  return <>
    {tab.status === "connected" && <Reading key={tab.tabId + ":" + tab.connectSeq}
      id={tab.tabId} label={split ? split.stacked ? "上 " : "左 " : ""} />}
    {split && split.status === "connected" && <Reading key={split.paneId + ":" + split.connectSeq}
      id={split.paneId} label={split.stacked ? "下 " : "右 "} />}
  </>;
}
