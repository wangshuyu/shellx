import { useRef, type ReactNode } from "react";
import { ChevronRight, FolderPlus, Globe, Plus, Server } from "lucide-react";

export function SessionSubmenu({ label, children }: { label: ReactNode; children: ReactNode }) {
  const popup = useRef<HTMLDivElement>(null);
  const position = () => {
    const el = popup.current;
    if (!el) return;
    const row = el.parentElement!.getBoundingClientRect();
    const flip = row.right + el.offsetWidth > window.innerWidth && row.left >= el.offsetWidth;
    el.style.left = flip ? "auto" : "100%";
    el.style.right = flip ? "100%" : "auto";
    el.style.top = Math.min(-5, window.innerHeight - row.top - el.offsetHeight - 4) + "px";
  };

  return (
    <div className="ctx-sub" onMouseEnter={position} onFocus={position}>
      <button className="ctx-item" onClick={(e) => e.stopPropagation()} aria-haspopup="true">
        <span className="ctx-item-label">{label}</span>
        <ChevronRight size={13} />
      </button>
      <div className="ctx-submenu" ref={popup}>{children}</div>
    </div>
  );
}

export function NewSessionMenu({ onFolder, onSession, onGateway }: {
  onGateway?: () => void;
  onFolder: () => void;
  onSession: () => void;
}) {
  return (
    <SessionSubmenu label={<><Plus size={13} /> 新建</>}>
      <button className="ctx-item" onClick={onFolder}>
        <FolderPlus size={13} /> 文件夹
      </button>
      <button className="ctx-item" onClick={onSession}>
        <Server size={13} /> 新对话
      </button>
      {onGateway && <button className="ctx-item" onClick={onGateway}>
        <Globe size={13} /> 堡垒机
      </button>}
    </SessionSubmenu>
  );
}
