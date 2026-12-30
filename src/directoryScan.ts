import type { DirListing } from "./types";

// Tasks may append children. An idle worker picks them up without waiting for its siblings.
export async function drainWork<T>(queue: T[], concurrency: number, run: (item: T) => Promise<void>, signal?: AbortSignal) {
  const limit = Math.min(6, Math.max(1, Math.trunc(concurrency) || 1));
  await new Promise<void>((resolve, reject) => {
    let active = 0;
    let failure: { reason: unknown } | undefined;
    function pump() {
      while (!failure && !signal?.aborted && active < limit && queue.length) {
        const item = queue.pop()!;
        active++;
        run(item).catch(reason => { failure ??= { reason }; })
          .finally(() => { active--; pump(); });
      }
      if (!active) {
        if (failure) reject(failure.reason);
        else resolve();
      }
    }
    pump();
  });
}

export type ScanResult = {
  files: number; directories: number; bytes: number; skipped: number; matches: number; paths: string[];
};

export async function scanDirectory(root: string, query: string, list: (path: string) => Promise<DirListing>,
  concurrency: number, signal: AbortSignal, update: (result: ScanResult) => void) {
  const term = query.trim().toLowerCase();
  const result: ScanResult = { files: 0, directories: 0, bytes: 0, skipped: 0, matches: 0, paths: [] };
  const queue = [{ path: root, depth: 0 }];
  const seen = new Set<string>();
  let last = 0;
  const publish = () => update({ ...result, paths: result.paths.slice() });
  await drainWork(queue, concurrency, async ({path, depth}) => {
    if (seen.has(path)) return;
    seen.add(path);
    let dir: DirListing;
    try { dir = await list(path); }
    catch (error) {
      if (!depth) throw error;
      result.skipped++;
      return;
    }
    if (signal.aborted) return;
    if (dir.path !== path && seen.has(dir.path)) return;
    seen.add(dir.path);
    for (const entry of dir.entries) {
      if (entry.name === "." || entry.name === "..") continue;
      if (entry.isDir) {
        result.directories++;
        if (depth >= 128) result.skipped++;
        else queue.push({ path: entry.path, depth: depth + 1 });
      } else {
        result.files++;
        result.bytes += entry.size;
      }
      if (term && entry.name.toLowerCase().includes(term)) {
        result.matches++;
        if (result.paths.length < 500) result.paths.push(entry.path);
      }
    }
    if (Date.now() - last >= 150) { last = Date.now(); publish(); }
  }, signal);
  if (!signal.aborted) publish();
}
