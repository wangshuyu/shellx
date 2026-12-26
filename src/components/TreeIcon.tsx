import { ArrowLeftRight, Folder, FolderOpen, Globe, Monitor, SquareTerminal } from "lucide-react";
import type { Protocol } from "../types";

type TreeIconKind = Protocol | "folder" | "openFolder" | "monitor";

const icons = {
  folder: Folder,
  openFolder: FolderOpen,
  ssh: SquareTerminal,
  ftp: ArrowLeftRight,
  jumpserver: Globe,
  monitor: Monitor,
};

export function TreeIcon({ kind }: { kind: TreeIconKind }) {
  const Icon = icons[kind];
  const folder = kind === "folder" || kind === "openFolder";
  return <Icon className={`tree-icon tree-icon-${folder ? "folder" : kind}`}
    size={16} strokeWidth={folder ? 1.6 : 1.7} aria-hidden="true" />;
}
