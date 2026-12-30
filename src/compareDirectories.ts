import { drainWork } from "./directoryScan.ts";
import type { DirListing, FileEntry } from "./types";

export type Difference = "left" | "right" | "type" | "size" | "content" | "nested" | "pending" | "incomplete";

type Pair = [FileEntry, FileEntry];
type Include = (entry: FileEntry, side: "left" | "right") => boolean;

// Track actual writes, not the original selection or unchecked preview items.
export function transferScope(base: string, local: boolean) {
  const key = (path: string) => local ? path.replaceAll("\\", "/").toLowerCase() : path;
  const prefix = key(base).replace(/\/+$/, "") + "/";
  const roots = new Set<string>();
  const root = (path: string) => path.slice(prefix.length).split("/", 1)[0];
  const touched = (path: string) => path.startsWith(prefix) && roots.has(root(path));
  return {
    record(path: string) {
      const target = key(path);
      if (target.startsWith(prefix)) roots.add(root(target));
    },
    get changed() { return roots.size > 0; },
    affects(path: string) {
      const target = key(path);
      return roots.size > 0 && (touched(target) || prefix.startsWith(target.replace(/\/+$/, "") + "/"));
    },
    merge(previous: FileEntry[], fresh: FileEntry[]) {
      const changed = new Map(fresh.filter(f => touched(key(f.path))).map(f => [key(f.path), f]));
      const entries: FileEntry[] = [];
      for (const entry of previous) {
        const path = key(entry.path);
        if (!touched(path)) entries.push(entry);
        else {
          const replacement = changed.get(path);
          if (replacement) entries.push(replacement);
          changed.delete(path);
        }
      }
      return entries.concat([...changed.values()]);
    },
  };
}

function compareLevel(left: FileEntry[], right: FileEntry[], include: Include) {
  const differences = new Map<string, Difference>();
  const pending: Pair[] = [];
  const remaining = new Map(right.map((entry) => [entry.name, entry]));
  for (const entry of left) {
    const other = remaining.get(entry.name);
    remaining.delete(entry.name);
    if (!include(entry, "left") || (other && !include(other, "right"))) continue;
    if (!other) {
      differences.set(entry.name, "left");
      continue;
    }
    if (entry.isDir !== other.isDir) {
      differences.set(entry.name, "type");
      continue;
    }
    if (!entry.isDir && entry.size !== other.size) differences.set(entry.name, "size");
    else if (entry.isDir || entry.size > 0) pending.push([entry, other]);
  }
  for (const entry of remaining.values()) {
    if (include(entry, "right")) differences.set(entry.name, "right");
  }
  return { differences, pending };
}

export interface Comparison {
  differences: Map<string, Difference>;
  count: number;
  scanned: number;
  checked: number;
  errors: Map<string, string>;
  reused: number;
  listedNow: number;
  checkedNow: number;
  running: boolean;
}

type Summary = Pick<Comparison, "count" | "scanned" | "checked">;
type PendingLevel = { paths: string; count: number; children: Pair[] };

function pairKey([a, b]: Pair) {
  return JSON.stringify([a.path, b.path, a.isDir, a.size, b.size, a.modified, b.modified]);
}

// Scoped to one tab, connection, pane arrangement and set of visibility rules.
export class ComparisonCache {
  // A large folder's file hashes must not evict the summaries of its siblings.
  private reads = new Map<string, Promise<string>>();
  private files = new Map<string, Summary>();
  private directories = new Map<string, Summary>();
  private levels = new Map<string, PendingLevel>();
  private pendingPairs = 0;
  private revision = 0;
  private parents = new Map<string, [DirListing, DirListing]>();

  // A running directory comparison and its transfer preview can read the same
  // file. Share only concurrent digest reads, never a later overwrite check.
  digest(side: "left" | "right", entry: FileEntry, read: () => Promise<string>) {
    if (!entry.modified) return read();
    const key = JSON.stringify([side, entry.path, entry.size, entry.modified]);
    const pending = this.reads.get(key);
    if (pending) return pending;
    const request = read().finally(() => {
      if (this.reads.get(key) === request) this.reads.delete(key);
    });
    this.reads.set(key, request);
    return request;
  }

  rememberParent(left: DirListing, right: DirListing) {
    const key = JSON.stringify([left.path, right.path]);
    this.parents.delete(key);
    if (this.parents.size >= 16) this.parents.delete(this.parents.keys().next().value!);
    this.parents.set(key, [left, right]);
  }

  takeParent(left: string, right: string) {
    const key = JSON.stringify([left, right]);
    const listings = this.parents.get(key);
    this.parents.delete(key);
    return listings;
  }

  get generation() { return this.revision; }

  get(pair: Pair) {
    return (pair[0].isDir ? this.directories : this.files).get(pairKey(pair));
  }

  pending(pair: Pair) { return this.levels.get(pairKey(pair)); }

  private forgetLevel(key: string) {
    const level = this.levels.get(key);
    if (!level) return;
    this.pendingPairs -= level.children.length;
    this.levels.delete(key);
  }

  // Remember the listing until all of its children finish, even across navigation.
  remember(pair: Pair, level: PendingLevel, generation: number) {
    if (generation !== this.revision || !level.children.length) return;
    const key = pairKey(pair);
    this.forgetLevel(key);
    this.levels.set(key, level);
    this.pendingPairs += level.children.length;
    while (this.pendingPairs > 50000) this.forgetLevel(this.levels.keys().next().value!);
  }

  save(pair: Pair, result: Summary, generation: number) {
    if (generation !== this.revision) return;
    const results = pair[0].isDir ? this.directories : this.files;
    const key = pairKey(pair);
    if (pair[0].isDir) this.forgetLevel(key);
    results.delete(key);
    if (results.size >= 50000) results.delete(results.keys().next().value!);
    results.set(key, result);
  }

  clear() {
    this.revision++;
    this.reads.clear();
    this.parents.clear();
    this.files.clear();
    this.directories.clear();
    this.levels.clear();
    this.pendingPairs = 0;
  }

  invalidate(...paths: string[]) {
    this.invalidateMatching((a, b) => paths.some(path => [a, b].some(p => within(p, path) || within(path, p))));
    function within(child: string, parent: string) {
      return child === parent || child.startsWith(parent.replace(/[\\/]+$/, "") + "/") ||
        child.startsWith(parent.replace(/[\\/]+$/, "") + "\\");
    }
  }

  invalidateTransfer(side: "left" | "right", affected: (path: string) => boolean) {
    this.invalidateMatching((a, b) => affected(side === "left" ? a : b));
  }

  private invalidateMatching(matches: (a: string, b: string) => boolean) {
    this.revision++;
    this.reads.clear();
    this.parents.clear();
    for (const results of [this.files, this.directories, this.levels]) {
      for (const key of results.keys()) {
        const [a, b] = JSON.parse(key) as [string, string];
        if (matches(a, b)) {
          if (results === this.levels) this.forgetLevel(key);
          else results.delete(key);
        }
      }
    }
  }
}

export async function compareDirectories(
  left: FileEntry[], right: FileEntry[], include: Include,
  list: (side: "left" | "right", path: string) => Promise<DirListing>,
  digest: (side: "left" | "right", entry: FileEntry) => Promise<string>,
  signal: AbortSignal, update: (result: Comparison) => void,
  cache = new ComparisonCache(),
  concurrency = 3,
  currentDirectory?: Pair,
) {
  if (signal.aborted) return;
  const generation = cache.generation;
  const { differences, pending } = compareLevel(left, right, include);
  const totals: Summary = { count: differences.size, scanned: 0, checked: 0 };
  let reused = 0;
  let listedNow = 0;
  let checkedNow = 0;
  const errors = new Map<string, string>();
  let lastUpdate = 0;
  function publish(running: boolean) {
    lastUpdate = Date.now();
    update({ differences: new Map(differences), ...totals, reused, listedNow, checkedNow, errors: new Map(errors), running });
  }

  // Each directory owns its counters. Concurrent siblings must not contribute
  // to one another's cache entries, even when their reads finish out of order.
  interface Job {
    pair: Pair;
    name: string;
    parent?: Job;
    paths?: string;
    remaining: number;
    failed: boolean;
    summary: Summary;
  }
  const queue: Job[] = [];

  function add(target: Summary, value: Summary) {
    target.count += value.count;
    target.scanned += value.scanned;
    target.checked += value.checked;
  }

  function mark(name: string, directory: boolean, count: number) {
    if (count) differences.set(name, directory ? "nested" : "content");
    else if (errors.has(name)) differences.set(name, "incomplete");
    else differences.delete(name);
  }

  function schedule(pair: Pair, parent?: Job) {
    const name = parent?.name ?? pair[0].name;
    const cached = cache.get(pair);
    if (cached) {
      add(totals, cached);
      reused += cached.scanned + cached.checked;
      if (parent) add(parent.summary, cached);
      else mark(name, pair[0].isDir, cached.count);
      return;
    }
    if (parent) parent.remaining++;
    else differences.set(name, "pending");
    queue.push({ pair, name, parent, remaining: 0, failed: false, summary: { count: 0, scanned: 0, checked: 0 } });
  }

  function finish(job: Job) {
    while (!job.remaining) {
      if (!job.failed) cache.save(job.pair, job.summary, generation);
      const parent = job.parent;
      if (!parent) {
        mark(job.name, job.pair[0].isDir, job.summary.count);
        return;
      }
      add(parent.summary, job.summary);
      parent.failed ||= job.failed;
      parent.remaining--;
      job = parent;
    }
  }

  async function run(job: Job) {
    const [a, b] = job.pair;
    try {
      if (a.isDir) {
        let level = cache.pending(job.pair);
        if (!level) {
          listedNow++;
          const [l, r] = await Promise.allSettled([list("left", a.path), list("right", b.path)]);
          if (signal.aborted) return;
          if (l.status === "rejected") throw l.reason;
          if (r.status === "rejected") throw r.reason;
          const { differences, pending } = compareLevel(l.value.entries, r.value.entries, include);
          level = { paths: JSON.stringify([l.value.path, r.value.path]), count: differences.size, children: pending.reverse() };
          cache.remember(job.pair, level, generation);
        } else {
          reused++;
        }
        job.paths = level.paths;
        for (let p = job.parent; p; p = p.parent) {
          if (p.paths === job.paths) throw new Error("重复目录路径");
        }
        job.summary.scanned = 1;
        job.summary.count = level.count;
        add(totals, job.summary);
        for (const child of level.children) schedule(child, job);
      } else {
        checkedNow++;
        const [l, r] = await Promise.allSettled([
          cache.digest("left", a, () => digest("left", a)),
          cache.digest("right", b, () => digest("right", b)),
        ]);
        if (signal.aborted) return;
        if (l.status === "rejected") throw l.reason;
        if (r.status === "rejected") throw r.reason;
        job.summary.count = Number(l.value !== r.value);
        job.summary.checked = 1;
        add(totals, job.summary);
      }
    } catch (error) {
      if (signal.aborted) return;
      job.failed = true;
      if (!errors.has(job.name)) errors.set(job.name, `${a.path} ↔ ${b.path}：${String(error)}`);
    }
    if (job.summary.count && (job.parent || a.isDir)) differences.set(job.name, "nested");
    finish(job);
    if (Date.now() - lastUpdate >= 150) publish(true);
  }

  for (const pair of pending.reverse()) schedule(pair);
  if (queue.length) publish(true);

  // A directory releases its slot as soon as its listing arrives. Children
  // use the same pool, so even one large folder can fill all available slots.
  await drainWork(queue, concurrency, run, signal);
  if (signal.aborted) return;
  // A scan started inside a folder also completes that folder's row in its parent.
  if (currentDirectory && !errors.size) {
    cache.save(currentDirectory, { ...totals, scanned: totals.scanned + 1 }, generation);
  }
  publish(false);
}
