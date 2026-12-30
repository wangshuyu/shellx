import type { TransferProgress } from "./types";

export type FileProgress = TransferProgress & { waiting?: boolean; source?: string };
export type BatchSummary = {
  total: number; sent: number; finished: number; started: number; firstError?: string;
};
export type TransferGroup = {
  id: string; name: string; isDir: boolean; direction: "upload" | "download";
  done: boolean; error?: string; batchError?: string; children: FileProgress[];
  index?: Map<string, number>; summary?: BatchSummary; archived?: BatchSummary & { count: number };
};

function count(sum: BatchSummary, file: FileProgress, sign = 1) {
  sum.total += sign * file.total;
  sum.sent += sign * file.transferred;
  if (file.done && !file.error) sum.finished += sign;
  if (!file.waiting) sum.started += sign;
  if (sign > 0 && file.error && !sum.firstError) sum.firstError = file.error;
}
export function summarize(files: FileProgress[], archived?: BatchSummary): BatchSummary {
  const sum = { total: 0, sent: 0, finished: 0, started: 0, ...archived };
  for (const file of files) count(sum, file);
  return sum;
}

export function indexGroup(group: TransferGroup): TransferGroup {
  const summary = summarize(group.children, group.archived);
  return { ...group, summary, error: group.done ? group.batchError ?? summary.firstError : group.error,
    index: group.done ? undefined : new Map(group.children.map((file, i) => [file.transferId, i])) };
}

export function applyProgress(group: TransferGroup, patches: Map<string, Partial<FileProgress>>): TransferGroup {
  if (group.done || !group.index || !group.summary) return group;
  const summary = { ...group.summary };
  let children: FileProgress[] | undefined;
  for (const [id, patch] of patches) {
    const i = group.index.get(id);
    if (i === undefined) continue;
    const before = group.children[i];
    if (before.done) continue;
    if (patch.transferred !== undefined && patch.transferred < before.transferred && !patch.done) continue;
    const after = { ...before, ...patch, waiting: false };
    if (after.done && !after.error) after.transferred = after.total;
    count(summary, before, -1);
    count(summary, after);
    children ??= group.children.slice();
    children[i] = after;
  }
  return children ? { ...group, children, summary } : group;
}

export function finishGroup(group: TransferGroup, failure?: string): TransferGroup {
  // Retain failures and a bounded sample of successes, with full group totals.
  const children: FileProgress[] = [];
  const archived = { ...summarize([]), count: 0 };
  for (const child of group.children) {
    const file = child.done ? child : { ...child, done: true, waiting: false, error: failure };
    if (!file.error && children.length >= 500) {
      count(archived, file);
      archived.count++;
    } else children.push(file);
  }
  return indexGroup({ ...group, children, archived, done: true, batchError: failure });
}

export function removeTransferFile(group: TransferGroup, id: string): TransferGroup[] {
  const children = group.children.filter(child => child.transferId !== id);
  if (!children.length && !group.archived?.count) return [];
  return [indexGroup({ ...group, children })];
}

export const rowHeight = 32;
export function transferWindow(offset: number, height: number, count: number) {
  const first = Math.min(count, Math.max(0, Math.floor(offset / rowHeight) - 6));
  const last = Math.min(count, Math.max(first, Math.ceil((offset + height) / rowHeight) + 6));
  return { first, last, before: first * rowHeight, after: (count - last) * rowHeight };
}
