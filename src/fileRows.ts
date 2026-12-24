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
