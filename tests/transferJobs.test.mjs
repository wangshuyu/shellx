import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/api.ts";
import { ComparisonCache } from "../src/compareDirectories.ts";
import { buildJobs, runJobs, permissionBits } from "../src/transferJobs.ts";
import { parseXshell } from "../src/xshell.ts";

const file = (name, path = "/src/" + name, size = 3) => ({
  name,
  path,
  size,
  modified: 1,
  permissions: "-rw-r--r--",
  isDir: false,
});
const options = {
  tab: "test",
  ftp: false,
  from: "local",
  to: "remote",
  base: "/dst",
  sync: false,
  list: async () => ({ entries: [] }),
  include: () => true,
  check: async () => {},
};
const unexpected = () => assert.fail("unexpected conflict");

test("Xshell UTF-16 import preserves non-secret fields only", () => {
  const raw = Buffer.from(
    "\ufeff[CONNECTION]\r\nHost=dev.example\r\nPort=2202\r\nProtocol=SSH\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=alice\r\nPassword=secret",
    "utf16le",
  );
  const parsed = parseXshell("开发/应用.xsh", raw);
  assert.deepEqual(
    [parsed.name, parsed.group, parsed.host, parsed.port, parsed.username],
    ["应用", "开发", "dev.example", 2202, "alice"],
  );
  assert.ok(!JSON.stringify(parsed).includes("secret"));
  assert.throws(() => parseXshell("bad.xsh", Buffer.from("[CONNECTION]\nHost=h\nProtocol=RDP")));
});

test("permissions and conflicting destination names", async () => {
  assert.equal(permissionBits("drwxr-xr-x"), 0o755);
  assert.equal(permissionBits("-rw-r-----"), 0o640);
  const list = async () => ({ entries: [file("a.txt"), file("a (1).txt"), file("b.txt")] });
  let prompts = 0;
  const jobs = await buildJobs([file("a.txt"), file("b.txt")], { ...options, list }, async () => {
    prompts++;
    return { choice: "rename", all: true };
  });
  assert.equal(prompts, 1);
  assert.deepEqual(
    jobs.map((j) => j.dst),
    ["/dst/a (2).txt", "/dst/b (1).txt"],
  );
  await assert.rejects(
    buildJobs([file("a?"), file("a*")], { ...options, to: "local", from: "remote" }, unexpected),
  );
});

test("one-way sync ignores identical and excluded files and never schedules deletions", async (t) => {
  t.mock.method(api, "readComparisonFile", async () => "same");
  const list = async () => ({ entries: [file("a"), file("old"), file("changed", "/dst/changed", 4)] });
  const jobs = await buildJobs(
    ["a", "b", "omit", "changed"].map((n) => file(n)),
    { ...options, list, sync: true, include: (f) => f.name !== "omit" },
    unexpected,
  );
  assert.deepEqual(
    jobs.map((j) => j.dst),
    ["/dst/b", "/dst/changed"],
  );
});

test("recursive difference download checks equal sizes and respects exclusions on both sides", async (t) => {
  const dir = (path) => ({ ...file("folder", path), isDir: true });
  const files = (base, names) => names.map(name => file(name, base + "/" + name));
  const listings = {
    "/dst": [dir("/dst/folder")],
    "/src/folder": files("/src/folder", ["same", "changed", "new", "ignored", "protected"]),
    "/dst/folder": files("/dst/folder", ["same", "changed", "only-here", "protected"]),
  };
  let comparisons = 0;
  t.mock.method(api, "readComparisonFile", async (_, kind, path) =>
    path.endsWith("/changed") ? kind : "same");
  const jobs = await buildJobs([dir("/src/folder")], {
    ...options, sync: true, from: "remote", to: "local",
    list: async (_, path) => ({ entries: listings[path] }),
    include: f => f.name !== "ignored",
    includeTarget: f => f.name !== "protected",
    onCompare: () => comparisons++,
  }, unexpected);
  assert.equal(comparisons, 2);
  assert.deepEqual(jobs.map(j => [j.dst, !!j.existing]), [
    ["/dst/folder/changed", true], ["/dst/folder/new", false],
  ]);
});

test("preview reuses both comparison directions and rechecks changed metadata", async t => {
  const cache = new ComparisonCache();
  const a = file("a"), b = file("b");
  const right = [file("a", "/dst/a"), file("b", "/dst/b")];
  const digest = t.mock.method(api, "readComparisonFile", async (_, kind, path) =>
    path.endsWith("/a") ? "same" : kind);
  const opts = { ...options, sync: true, comparison: { cache, forward: true },
    list: async () => ({ entries: right }) };
  assert.deepEqual((await buildJobs([a,b], opts, unexpected)).map(j => j.src.name), ["b"]);
  assert.equal(digest.mock.callCount(), 4);
  const reverse = { ...opts, from: "remote", to: "local", base: "/src",
    comparison: { cache, forward: false }, list: async () => ({ entries: [a,b] }) };
  assert.deepEqual((await buildJobs(right, reverse, unexpected)).map(j => j.src.name), ["b"]);
  assert.equal(digest.mock.callCount(), 4);
  right[0].modified++;
  await buildJobs([a,b], opts, unexpected);
  assert.equal(digest.mock.callCount(), 6);
});

test("preview limits parallel directory reads, skips empty directories and serializes FTP", async () => {
  const dirs = Array.from({length: 12}, (_, i) => ({ ...file(String(i)), isDir: true }));
  for (const ftp of [false, true]) {
    let active = 0, peak = 0;
    const list = async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { entries: [] };
    };
    const jobs = await buildJobs(dirs, { ...options, sync: true, list, ftp, concurrency: 3 }, unexpected);
    assert.equal(peak, ftp ? 1 : 3);
    assert.deepEqual(jobs, []);
  }
});

test("parallel workers consume each nested job once, retry only failed paths", async (t) => {
  const dir = { ...file("folder"), isDir: true };
  const files = [1, 2, 3, 4, 5].map((n) => file(String(n), "/src/folder/" + n));
  const list = async (kind) => ({ entries: kind === "local" ? files : [] });
  const jobs = await buildJobs([dir], { ...options, list }, unexpected);
  const writes = [];
  t.mock.method(api, "sftpMkdir", async () => {});
  t.mock.method(api, "sftpUpload", async (_, src) => {
    writes.push(src);
    if (src.endsWith("3")) throw Error("retry");
  });
  const failed = await runJobs(jobs, options, 3);
  assert.equal(writes.length, 5);
  assert.equal(new Set(writes).size, 5);
  const again = await buildJobs([dir], { ...options, list, retryOnly: new Set(failed.keys()) }, unexpected);
  assert.deepEqual(
    again.map((j) => j.dst),
    ["/dst/folder/3"],
  );
});

test("failed replacement restores the original before cleaning up", async (t) => {
  const existing = file("a", "/dst/a");
  const ops = [];
  t.mock.method(api, "sftpUpload", async () => {});
  t.mock.method(api, "remoteChmod", async () => {});
  t.mock.method(api, "sftpDelete", async (_, path) => ops.push(["remove", path]));
  t.mock.method(api, "sftpRename", async (_, a, b) => {
    ops.push([a, b]);
    if (ops.length === 2) throw Error("rename failed");
  });
  const list = async () => ({ entries: [existing] });
  const jobs = await buildJobs([file("a")], { ...options, list }, async () => ({ choice: "overwrite" }));
  const failed = await runJobs(jobs, { ...options, list }, 1);
  assert.equal(failed.size, 1);
  assert.deepEqual(ops[2], [ops[0][1], existing.path]);
  assert.deepEqual(ops[3], ["remove", ops[1][0]]);
});

test("removing queued and active files skips only those ids and never retries them", async (t) => {
  const files = ["a", "b", "c", "d"].map((n) => file(n));
  const jobs = await buildJobs(files, options, unexpected);
  const removed = new Set([jobs[1].id]);
  const sent = [];
  t.mock.method(api, "sftpUpload", async (_, src, dst, overwrite, id) => {
    sent.push(id);
    if (id === jobs[0].id) {
      removed.add(id);
      throw Error("已取消传输");
    }
  });
  const failed = await runJobs(jobs, { ...options, removed }, 2);
  assert.deepEqual(sent, [jobs[0].id, jobs[2].id, jobs[3].id]);
  assert.equal(failed.size, 0);
});

test("stopping all workers leaves waiting files untouched", async (t) => {
  const jobs = await buildJobs(["a", "b", "c", "d"].map(n => file(n)), options, unexpected);
  let stopped = false;
  const sent = [];
  t.mock.method(api, "sftpUpload", async (_, src) => {
    sent.push(src);
    stopped = true;
  });
  const check = async () => { if (stopped) throw Error("已取消传输"); };
  await assert.rejects(runJobs(jobs, { ...options, check }, 2), /已取消/);
  assert.deepEqual(sent, ["/src/a", "/src/b"]);
});

test("removing an overwrite before commit preserves the original", async (t) => {
  const removed = new Set();
  const existing = file("a", "/dst/a");
  const list = async () => ({ entries: [existing] });
  const jobs = await buildJobs([file("a")], { ...options, list }, async () => ({ choice: "overwrite" }));
  t.mock.method(api, "sftpUpload", async (_, src, dst, overwrite, id) => removed.add(id));
  const cleanup = t.mock.method(api, "sftpDelete", async () => {});
  const rename = t.mock.method(api, "sftpRename", async () => {});
  const writes = [];
  const failed = await runJobs(jobs, { ...options, list, removed, onWrite: path => writes.push(path) }, 1);
  assert.deepEqual(writes, []);
  assert.equal(failed.size, 0);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.match(cleanup.mock.calls[0].arguments[1], /^\/dst\/\.shellx-/);
});


test("1,000 replacements use one listing and recheck each destination before installation", async t => {
  let lists = 0, checks = 0;
  const renamed = new Set();
  const sources = Array.from({length: 1000}, (_, i) => file(String(i)));
  const targets = sources.map(f => file(f.name, "/dst/" + f.name));
  for (const op of ["sftpUpload", "remoteChmod", "sftpDelete"]) t.mock.method(api, op, async () => {});
  t.mock.method(api, "sftpRename", async (_, from, to) => { renamed.add(from); renamed.add(to); });
  const opts = {
    ...options,
    list: async () => { lists++; return { entries: targets }; },
    stat: async path => { checks++; return [3, path === "/dst/789" ? 2 : 1]; },
  };
  const jobs = await buildJobs(sources, opts, async () => ({ choice: "overwrite", all: true }));
  const failures = await runJobs(jobs, opts, 6);
  assert.deepEqual([lists, checks, failures.size], [1, 1000, 1]);
  assert.match(failures.get("/src/789"), /目标已变化/);
  assert.ok(!renamed.has("/dst/789"));
  assert.ok(renamed.has("/dst/999"));
});

test("diff replacement checks only the selected destination in either direction", async () => {
  const replace = file("a", "/dst/a");
  for (const to of ["remote", "local"]) {
    const opts = {
      ...options, replace, to, from: to === "remote" ? "local" : "remote",
      list: unexpected,
      stat: async path => {
        assert.equal(path, replace.path);
        return [3, 1, to === "remote" ? "-rw-------" : null];
      },
    };
    const [job] = await buildJobs([file("a")], opts, unexpected);
    assert.equal(job.dst, replace.path);
    assert.equal(job.existing.permissions, to === "remote" ? "-rw-------" : replace.permissions);
    for (const changed of [[4, 1], [3, 2]]) {
      await assert.rejects(buildJobs([file("a")], {
        ...opts, stat: async () => [...changed, replace.permissions],
      }, unexpected), /目标文件已变化/);
    }
    await assert.rejects(buildJobs([file("a")], { ...opts, base: "/other" }, unexpected), /目标路径已变化/);
  }
});
