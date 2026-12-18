import type { DirListing, FileEntry } from "./types";

export type Difference = "left" | "right" | "type" | "size" | "content" | "nested" | "pending" | "incomplete";

type Pair = [FileEntry, FileEntry];
type Include = (entry: FileEntry, side: "left" | "right") => boolean;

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
  running: boolean;
}

type Summary = Pick<Comparison, "count" | "scanned" | "checked">;

function pairKey([a, b]: Pair) {
  return JSON.stringify([a.path, b.path, a.isDir, a.size, b.size, a.modified, b.modified]);
}

// Scoped to one tab, connection, pane arrangement and set of visibility rules.
export class ComparisonCache {
  private results = new Map<string, Summary>();
  private revision = 0;

  get generation() { return this.revision; }

  get(pair: Pair) { return this.results.get(pairKey(pair)); }

  save(pair: Pair, result: Summary, generation: number) {
    if (generation !== this.revision) return;
    if (this.results.size >= 50000) this.results.delete(this.results.keys().next().value!);
    this.results.set(pairKey(pair), result);
  }

  clear() {
    this.revision++;
    this.results.clear();
  }

  invalidate(path: string) {
    this.revision++;
    const within = (child: string, parent: string) =>
      child === parent || child.startsWith(parent + "/") || child.startsWith(parent + "\\");
    for (const key of this.results.keys()) {
      const [a, b] = JSON.parse(key) as [string, string];
      if ([a, b].some((p) => within(p, path) || within(path, p))) this.results.delete(key);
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
) {
  if (signal.aborted) return;
  const generation = cache.generation;
  const { differences, pending } = compareLevel(left, right, include);
  const totals: Summary = { count: differences.size, scanned: 0, checked: 0 };
  let reused = 0;
  const errors = new Map<string, string>();
  let lastUpdate = 0;
  function publish(running: boolean) {
    lastUpdate = Date.now();
    update({ differences: new Map(differences), ...totals, reused, errors: new Map(errors), running });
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
        const [l, r] = await Promise.allSettled([list("left", a.path), list("right", b.path)]);
        if (signal.aborted) return;
        if (l.status === "rejected") throw l.reason;
        if (r.status === "rejected") throw r.reason;
        job.paths = JSON.stringify([l.value.path, r.value.path]);
        for (let p = job.parent; p; p = p.parent) {
          if (p.paths === job.paths) throw new Error("重复目录路径");
        }
        const level = compareLevel(l.value.entries, r.value.entries, include);
        job.summary.scanned = 1;
        job.summary.count = level.differences.size;
        add(totals, job.summary);
        for (const child of level.pending.reverse()) schedule(child, job);
      } else {
        const [l, r] = await Promise.allSettled([digest("left", a), digest("right", b)]);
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
  const limit = Math.min(6, Math.max(1, Math.trunc(concurrency) || 1));
  await new Promise<void>((resolve, reject) => {
    let active = 0;
    function pump() {
      while (!signal.aborted && active < limit && queue.length) {
        active++;
        run(queue.pop()!).then(() => {
          active--;
          pump();
        }, reject);
      }
      if (!active) resolve();
    }
    pump();
  });
  if (!signal.aborted) publish(false);
}
