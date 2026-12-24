// Preserve the original key used by saved sessions and backups.
export const DEFAULT_GROUP = "默认分组";

export function folderLabel(group: string) {
  const name = group.trim() || DEFAULT_GROUP;
  if (name === DEFAULT_GROUP) return "默认文件夹";
  return name === "默认文件夹" ? "默认文件夹（自定义）" : name;
}

export function compareGroups(a: string, b: string): number {
  if (a === b) return 0;
  if (a === DEFAULT_GROUP) return -1;
  if (b === DEFAULT_GROUP) return 1;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export interface SessionDrop {
  group: string;
  anchorId: string | null;
  after: boolean;
}
