import type { FileEntry } from "./types";

export type SortKey = "name" | "size" | "modified";
export type SortDir = "asc" | "desc";

export interface SortState {
  key: SortKey;
  dir: SortDir;
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortEntries(entries: FileEntry[], sort: SortState): FileEntry[] {
  const mult = sort.dir === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (sort.key === "name") {
      return nameCollator.compare(a.name, b.name) * mult;
    }
    if (sort.key === "size") {
      return (a.size - b.size) * mult;
    }
    return (a.modified - b.modified) * mult;
  });
}

// The clicked side supplies the sort value for pairs. Unpaired entries use their own value.
export function alignFileRows(left: FileEntry[], right: FileEntry[], sort: SortState, side: "local" | "remote") {
  const leftByName = new Map(left.map(entry => [entry.name, entry]));
  const rightByName = new Map(right.map(entry => [entry.name, entry]));
  const primary = side === "local" ? leftByName : rightByName;
  const other = side === "local" ? right : left;
  const entries = [...primary.values(), ...other.filter(entry => !primary.has(entry.name))];
  return sortEntries(entries, sort).map(({ name }) => ({
    name,
    left: leftByName.get(name),
    right: rightByName.get(name),
  }));
}

const rowIndices = new WeakMap<FileEntry[], Map<string, number>>();

export function rowIndex(entries: FileEntry[], path: string): number {
  let index = rowIndices.get(entries);
  if (!index) {
    index = new Map();
    entries.forEach((file, i) => index!.set(file.path, i));
    rowIndices.set(entries, index);
  }
  return index.get(path) ?? -1;
}

export function selectedRows(entries: FileEntry[], selected: Set<string>) {
  if (!selected.size) return [];
  if (selected.size * 8 >= entries.length) return entries.filter(entry => selected.has(entry.path));
  return [...selected].map(path => rowIndex(entries, path)).filter(i => i >= 0)
    .sort((a, b) => a - b).map(i => entries[i]);
}

export function formatSize(bytes: number, isDir: boolean): string {
  if (isDir) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
