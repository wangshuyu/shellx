import { drainWork } from "./directoryScan.ts";
import { api as defaultApi, fileApi } from "./api.ts";
import type { ComparisonCache } from "./compareDirectories";
import type { DirListing, FileEntry } from "./types";
export type Kind = "local" | "remote";
export type Options = {
  batch?: string;
  stat?: (path: string) => Promise<[number, number, (string | null)?]>;
  tab: string;
  ftp: boolean;
  from: Kind;
  to: Kind;
  base: string;
  list: (kind: Kind, path: string, background: boolean) => Promise<DirListing>;
  include: (file: FileEntry) => boolean;
  sync: boolean;
  includeTarget?: (entry: FileEntry) => boolean;
  concurrency?: number;
  comparison?: { cache: ComparisonCache; forward: boolean };
  onCompare?: (cached: boolean) => void;
  replace?: FileEntry;
  retryOnly?: Set<string>;
  removed?: Set<string>;
  onDone?: (id: string, error?: string) => void;
  onWrite?: (path: string) => void;
  check: () => Promise<void>;
};
type Job = { id: string; src: FileEntry; dst: string; existing?: FileEntry; resume?: boolean; parents: string[] };

function safeName(name: string, kind: Kind) {
  if (!name || name === "." || name === ".." || /[\/\r\n\0]/.test(name)) throw Error("无效文件名 " + name);
  if (kind === "remote") return name;
  const clean = name.replace(/[<>:"\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
  if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean))
    throw Error("Windows 不支持该文件名 " + name);
  return clean;
}

export async function buildJobs(
  entries: FileEntry[],
  o: Options,
  conflict: (
    src: FileEntry,
    dst: FileEntry,
    resumable: boolean,
  ) => Promise<{ choice: string; all: boolean }>,
) {
  const api = o.batch ? fileApi(o.batch, o.tab) : defaultApi;
  const jobs: Job[] = [];
  const rules = new Map<boolean, string>();
  async function resolveConflict(src: FileEntry, existing: FileEntry) {
    const eligible = o.from !== o.to && existing.size > 0 && existing.size < src.size;
    const previous = rules.get(eligible);
    if (previous) return previous;
    const decision = await conflict(src, existing, eligible);
    if (decision.all) rules.set(eligible, decision.choice);
    return decision.choice;
  }
  const key = (path: string) => (o.to === "local" ? path.replaceAll("\\", "/").toLowerCase() : path);
  const join = (base: string, name: string) =>
    base.replace(/[\\/]+$/, "") + (o.to === "local" && base.includes("\\") ? "\\" : "/") + name;
  const protocol = o.ftp ? "ftp" : "sftp";
  const digest = (kind: Kind, f: FileEntry) =>
    api.readComparisonFile(o.tab, kind === "local" ? "local" : protocol, f.path, f.size);
  const work: Array<() => Promise<void>> = [];
  const generation = o.comparison?.cache.generation;
  async function identical(src: FileEntry, dst: FileEntry) {
    if (src.size !== dst.size) return false;
    if (src.size === 0) return true;
    const pair: [FileEntry, FileEntry] = o.comparison?.forward ? [src, dst] : [dst, src];
    const cache = src.modified && dst.modified ? o.comparison?.cache : undefined;
    const cached = cache?.get(pair);
    o.onCompare?.(!!cached);
    if (cached) return cached.count === 0;
    const forward = o.comparison?.forward;
    const [a, b] = await Promise.all([
      cache ? cache.digest(forward ? "left" : "right", src, () => digest(o.from, src)) : digest(o.from, src),
      cache ? cache.digest(forward ? "right" : "left", dst, () => digest(o.to, dst)) : digest(o.to, dst),
    ]);
    if (cache && generation !== undefined)
      cache.save(pair, { count: Number(a !== b), checked: 1, scanned: 0 }, generation);
    return a === b;
  }
  async function visit(files: FileEntry[], base: string, parents: string[], exists: boolean, depth = 0) {
    await o.check();
    let targets: FileEntry[] = [];
    const target = o.replace;
    if (depth === 0 && target && !o.ftp && o.stat && files.length === 1 && !files[0].isDir) {
      const dst = join(base, safeName(files[0].name, o.to));
      if (key(dst) !== key(target.path)) throw Error("目标路径已变化，请重新对比");
      const [size, modified, permissions] = await o.stat(target.path);
      if (o.to === "remote" && !permissions) throw Error("无法校验目标文件权限，请重新对比");
      targets = [{ ...target, size, modified, permissions: permissions ?? target.permissions }];
    } else if (exists) {
      targets = (await o.list(o.to, base, true)).entries;
    }
    const byName = new Map(targets.map((f) => [key(f.name), f]));
    const used = new Set(byName.keys());
    const planned = new Set<string>();
    for (const src of files) {
      await o.check();
      if ((depth || o.sync) && !o.include(src)) continue;
      if (o.retryOnly && !src.isDir && !o.retryOnly.has(src.path)) continue;
      let name = safeName(src.name, o.to);
      let dst = join(base, name);
      const existing = byName.get(key(name));
      if (o.sync && existing && o.includeTarget && !o.includeTarget(existing)) continue;
      if (planned.has(key(name))) throw Error("多个文件映射到同一目标 " + dst);
      if (o.from === o.to && (key(src.path) === key(dst) || key(dst).startsWith(key(src.path) + "/")))
        throw Error("不能复制到原位置或子目录");
      if (existing && existing.isDir !== src.isDir) throw Error("同名文件与目录冲突，请先重命名 " + dst);
      if (
        o.replace &&
        (!existing ||
          existing.path !== o.replace.path ||
          existing.modified !== o.replace.modified ||
          existing.size !== o.replace.size)
      )
        throw Error("目标文件已变化，请重新对比");
      let resume = false;
      if (src.isDir) {
        if (depth >= 128) throw Error("目录层级过深，请确认是否存在循环链接");
        const descend = async () => {
          const children = (await o.list(o.from, src.path, true)).entries;
          if (!o.sync && !o.retryOnly && !children.length && !existing)
            jobs.push({ id: "job-" + crypto.randomUUID(), src, dst, parents: [...parents, dst] });
          if (children.length)
            await visit(children, dst, existing ? parents : [...parents, dst], !!existing, depth + 1);
        };
        if (o.sync) work.push(descend);
        else await descend();
      } else {
        let target = existing;
        if (existing && o.sync) {
          planned.add(key(name));
          work.push(async () => {
            if (!await identical(src, existing))
              jobs.push({ id: "job-" + crypto.randomUUID(), src, dst, existing, parents });
          });
          continue;
        } else if (existing && !o.replace) {
          const choice = await resolveConflict(src, existing);
          if (
            choice === "skip" ||
            (choice === "newer" && (!existing.modified || src.modified <= existing.modified))
          )
            continue;
          if (choice === "rename") {
            const dot = name.lastIndexOf(".");
            const stem = dot > 0 ? name.slice(0, dot) : name;
            const ext = name.slice(stem.length);
            for (let n = 1; used.has(key(name)); n++) name = stem + " (" + n + ")" + ext;
            dst = join(base, name);
            target = undefined;
          }
          resume = choice === "resume";
        }
        jobs.push({ id: "job-" + crypto.randomUUID(), src, dst, existing: target, resume, parents });
      }
      used.add(key(name));
      planned.add(key(name));
    }
  }
  if (o.ftp && o.from === "remote" && o.to === "remote") throw Error("FTP 不支持服务器内复制");
  await visit(entries, o.base, [], true);
  // A single pool spans all levels. Never hold a slot while waiting for child jobs.
  if (o.sync) {
    const limit = o.ftp ? 1 : Math.max(1, Math.min(6, o.concurrency ?? 3));
    await drainWork(work, limit, async task => {
      await o.check();
      await task();
    });
    jobs.sort((a, b) => a.dst < b.dst ? -1 : a.dst > b.dst ? 1 : 0);
  }
  return jobs;
}
export async function runJobs(jobs: Job[], o: Options, concurrency: number) {
  const api = o.batch ? fileApi(o.batch, o.tab) : defaultApi;
  const { tab, ftp, from, to } = o;
  const remote = ftp
    ? {
        mkdir: api.ftpMkdir,
        rename: api.ftpRename,
        remove: api.ftpDelete,
        upload: api.ftpUpload,
        download: api.ftpDownload,
      }
    : {
        mkdir: api.sftpMkdir,
        rename: api.sftpRename,
        remove: api.sftpDelete,
        upload: api.sftpUpload,
        download: api.sftpDownload,
      };
  const rename = (a: string, b: string) =>
    to === "local" ? api.localRename(a, b) : remote.rename(tab, a, b);
  const remove = (path: string) =>
    to === "local" ? api.localDelete(path, false) : remote.remove(tab, path, false);
  const dirs = new Set<string>();
  for (const job of jobs) {
    if (o.removed?.has(job.id)) continue;
    for (const dir of job.parents) {
      if (dirs.has(dir)) continue;
      await o.check();
      if (to === "local") await api.localMkdir(dir);
      else await remote.mkdir(tab, dir);
      o.onWrite?.(dir);
      dirs.add(dir);
    }
  }
  async function copy(id: string, src: string, dst: string, resume: boolean) {
    if (from === to) {
      if (to === "local") return api.localCopy(tab, src, dst, id);
      return api.sftpCopy(tab, src, dst, id);
    }
    if (from === "local") return remote.upload(tab, src, dst, !resume, id);
    return remote.download(tab, src, dst, !resume, id);
  }
  async function run({ id, src, dst, existing, resume }: Job) {
    if (src.isDir) return;
    if (!existing || resume) {
      // A failed direct copy can leave a partial file.
      o.onWrite?.(dst);
      return copy(id, src.path, dst, !!resume);
    }
    // Keep the original until the replacement has finished writing.
    const parent = dst.slice(0, Math.max(dst.lastIndexOf("/"), dst.lastIndexOf("\\")) + 1);
    const tmp = parent + ".shellx-" + crypto.randomUUID();
    const old = tmp + ".old";
    let installed = false;
    try {
      await copy(id, src.path, tmp, false);
      await o.check();
      if (o.removed?.has(id)) return;
      if (to === "remote" && !ftp)
        await api.remoteChmod(tab, tmp, permissionBits(existing.permissions), false);
      // FTP LIST timestamps and MDTM can use different precision and time zones.
      const current = o.stat ? await o.stat(existing.path) : await o.list(to, parent, true).then(list => {
        const entry = list.entries.find(f => f.path === existing.path && !f.isDir);
        return entry && [entry.size, entry.modified];
      });
      if (!current || current[0] !== existing.size || current[1] !== existing.modified)
        throw Error("目标已变化，请重新检查 " + dst);
      await o.check();
      if (o.removed?.has(id)) return;
      await rename(dst, old);
      o.onWrite?.(dst);
      try {
        await rename(tmp, dst);
      } catch (error) {
        await rename(old, dst).catch(() => {
          throw Error("替换失败，原文件保留在 " + old);
        });
        throw error;
      }
      installed = true;
      await remove(old);
    } finally {
      if (!installed) await remove(tmp).catch(() => {});
    }
  }
  let next = 0;
  const failures = new Map<string, string>();
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      await o.check();
      if (o.removed?.has(job.id)) continue;
      try {
        await run(job);
        o.onDone?.(job.id);
      } catch (err) {
        if (o.removed?.has(job.id)) continue;
        failures.set(job.src.path, String(err));
        o.onDone?.(job.id, String(err));
      }
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(jobs.length, ftp ? 1 : Math.max(1, concurrency)) }, worker),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return failures;
}

export function permissionBits(mode: string) {
  return [...mode.slice(-9)].reduce((bits, c) => bits * 2 + Number("rwxst".includes(c)), 0);
}
