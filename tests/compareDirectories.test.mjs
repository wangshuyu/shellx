import assert from "node:assert/strict";
import test from "node:test";
import { compareDirectories, ComparisonCache, transferScope } from "../src/compareDirectories.ts";

const file = (name, size = 1, modified = 1) => ({ name, path: name, size, modified, isDir: false });
const dir = (path) => ({ ...file(path.split("/").at(-1)), path, isDir: true });
const all = () => true;

test("transfer refresh only reads the written folder and preserves sibling differences", async () => {
  const cache = new ComparisonCache();
  const left = [dir("/src/app"), dir("/src/app-old")];
  const right = [dir("/dst/app"), dir("/dst/app-old")];
  const reads = [];
  let uploaded = false;
  let result;
  const scan = entries => compareDirectories(left, entries, all, async (_, path) => {
    reads.push(path);
    return { path, entries: [{ ...file("index"), path: path + "/index" }] };
  }, async (side, entry) => {
    reads.push(entry.path);
    return uploaded && entry.path.includes("/app/") ? "equal" : side;
  }, new AbortController().signal, value => { result = value; }, cache);
  await scan(right);
  assert.equal(result.count, 2);
  reads.length = 0;
  const scope = transferScope("/dst/", false);
  assert.equal(scope.changed, false);
  scope.record("/dst/app/index");
  uploaded = true;
  cache.invalidateTransfer("right", scope.affects);
  await scan(scope.merge(right, right.map(entry => ({ ...entry, modified: 2 }))));
  assert.deepEqual(reads.sort(), ["/dst/app", "/dst/app/index", "/src/app", "/src/app/index"]);
  assert.deepEqual([...result.differences], [["app-old", "nested"]]);
  assert.equal(result.count, 1);
});

test("Windows download refresh handles new files, drive roots and mixed separators", () => {
  const scope = transferScope("C:\\", true);
  scope.record("c:/App/a.txt");
  scope.record("c:/new.txt");
  assert.equal(scope.affects("C:\\app\\b.txt"), true);
  assert.equal(scope.affects("C:\\app2"), false);
  assert.equal(scope.affects("D:\\app"), false);
  const added = file("C:\\new.txt");
  assert.deepEqual(scope.merge([], [added, file("C:\\other")]), [added]);
});

test("returning from 1/1-1 reuses 2 and 3, including after refreshing only 1/1-1", async () => {
  const cache = new ComparisonCache();
  const tree = {
    root: [dir("root/1"), dir("root/2"), dir("root/3")],
    "root/1": [dir("root/1/1-1"), dir("root/1/1-2")],
    "root/1/1-1": [file("root/1/1-1/a")],
    "root/1/1-2": [file("root/1/1-2/b")],
    "root/2": [file("root/2/c")],
    "root/3": [file("root/3/d")],
  };
  const reads = [];
  let changed = false;
  async function visit(path) {
    let result;
    const entries = tree[path];
    const current = dir(path);
    await compareDirectories(entries, entries, all, async (_, child) => {
      reads.push(child);
      return { path: child, entries: tree[child] };
    }, async (side, entry) => {
      reads.push(entry.path);
      return changed && entry.path.endsWith("/a") ? side : "same";
    }, new AbortController().signal, update => { result = update; }, cache, 3,
    path === "root" ? undefined : [current, current]);
    return result;
  }
  await visit("root");
  reads.length = 0;
  await visit("root/1");
  await visit("root/1/1-1");
  assert.deepEqual(reads, []);
  changed = true;
  cache.invalidate("root/1/1-1");
  await visit("root/1/1-1");
  assert.deepEqual(reads, ["root/1/1-1/a", "root/1/1-1/a"]);
  reads.length = 0;
  assert.equal((await visit("root/1")).differences.get("1-1"), "nested");
  const parent = await visit("root");
  assert.deepEqual(Object.fromEntries(parent.differences), { 1: "nested" });
  assert.deepEqual([parent.listedNow, parent.checkedNow, parent.reused], [0, 0, 9]);
  assert.deepEqual(reads, []);
});

test("an interrupted sibling resumes at the unfinished file without relisting it", async () => {
  const cache = new ComparisonCache();
  const entries = [dir("2")];
  const controller = new AbortController();
  await compareDirectories(entries, entries, all,
    async () => ({ path: "2", entries: [file("2/a"), file("2/b")] }),
    async (_, entry) => {
      if (entry.name === "2/b") controller.abort();
      return "same";
    }, controller.signal, () => {}, cache, 1);
  const reads = [];
  let result;
  await compareDirectories(entries, entries, all, assert.fail,
    async (_, entry) => { reads.push(entry.name); return "same"; },
    new AbortController().signal, update => { result = update; }, cache);
  assert.deepEqual(reads, ["2/b", "2/b"]);
  assert.deepEqual([result.listedNow, result.checkedNow, result.reused], [0, 1, 2]);
});

test("a shared pool fills all slots inside a single folder and isolates subtree caches", async () => {
  const cache = new ComparisonCache();
  const root = [dir("root")];
  const branches = [dir("root/a"), dir("root/b")];
  const tree = {
    root: branches,
    "root/a": [file("root/a/1"), file("root/a/2"), file("root/a/3")],
    "root/b": [file("root/b/1"), file("root/b/2")],
  };
  let active = 0, peak = 0, reads = 0;
  async function delay(side, path) {
    if (side !== "right") return;
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, path === "root/a" ? 12 : 2));
    active--;
  }
  async function scan(entries) {
    let result;
    await compareDirectories(entries, entries, all, async (side, path) => {
      await delay(side, path);
      return { path, entries: tree[path] };
    }, async (side, entry) => {
      await delay(side, entry.path);
      return entry.path.includes("/a/") ? side : "same";
    }, new AbortController().signal, (value) => { result = value; }, cache, 3);
    return result;
  }
  const first = await scan(root);
  assert.equal(peak, 3);
  assert.deepEqual([first.count, first.scanned, first.checked], [3, 3, 5]);
  const children = await scan(branches);
  assert.deepEqual(Object.fromEntries(children.differences), { a: "nested" });
  assert.deepEqual([children.count, children.scanned, children.checked, children.reused], [3, 2, 5, 7]);
  assert.equal(reads, 8);
});

test("cancellation stops queued reads and discards late concurrent completions", async () => {
  const controller = new AbortController();
  const entries = Array.from({ length: 10 }, (_, i) => file(String(i)));
  const updates = [];
  const reads = [];
  const scan = compareDirectories(entries, entries, all, assert.fail, async (side, entry) => {
    if (side === "right") reads.push(entry.name);
    return "same";
  }, controller.signal, (value) => updates.push(value), new ComparisonCache(), 4);
  controller.abort();
  await scan;
  assert.deepEqual(reads, ["0", "1", "2", "3"]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].running, true);
});

test("enter and return reuse completed comparisons, refresh forces new reads", async () => {
  const cache = new ComparisonCache();
  const root = [dir("project")];
  const children = [file("project/a"), file("project/b")];
  let listings = 0, reads = 0, changed = true;
  async function run(entries) {
    const updates = [];
    await compareDirectories(entries, entries, all, async (_, path) => {
      listings++;
      return { path, entries: children };
    }, async (side, entry) => {
      reads++;
      return changed && entry.name === "project/a" ? side : "same";
    }, new AbortController().signal, (value) => updates.push(value), cache);
    return updates;
  }
  assert.equal((await run(root)).at(-1).count, 1);
  const child = await run(children);
  assert.equal(child.length, 1);
  assert.equal(child[0].differences.get("project/a"), "content");
  const parent = await run(root);
  assert.equal(parent.length, 1);
  assert.equal(parent[0].differences.get("project"), "nested");
  assert.equal(parent[0].reused, 3);
  assert.deepEqual([listings, reads], [2, 4]);
  changed = false;
  cache.invalidate("project/a");
  assert.equal((await run(root)).at(-1).count, 0);
  assert.deepEqual([listings, reads], [4, 6]);
  cache.clear();
  changed = true;
  assert.equal((await run(root)).at(-1).count, 1);
  assert.deepEqual([listings, reads], [6, 10]);
});

test("interrupted scans retain completed pairs and retry unfinished work", async () => {
  const cache = new ComparisonCache();
  const entries = [file("first"), file("second")];
  const reads = [];
  const first = new AbortController();
  const digest = async (_, entry) => {
    reads.push(entry.name);
    if (entry.name === "second") first.abort();
    return "same";
  };
  await compareDirectories(entries, entries, all, assert.fail, digest, first.signal, () => {}, cache, 1);
  let result;
  await compareDirectories(entries, entries, all, assert.fail, digest, new AbortController().signal,
    (value) => { result = value; }, cache);
  assert.deepEqual(reads, ["first", "first", "second", "second", "second", "second"]);
  assert.equal(result.reused, 1);
  assert.equal(result.checked, 2);
  assert.equal(result.running, false);
});

test("deep changes roll up once, excluding hidden pairs and identical folders", async () => {
  const root = [dir("project"), dir("equal"), dir("skip")];
  const updates = [];
  await compareDirectories([...root, dir("unique")], root,
    (entry, side) => !(side === "left" && entry.name === "skip"),
    async (side, path) => {
      const tree = {
        project: [dir("project/lib")],
        "project/lib": [dir("project/lib/src"), dir("project/lib/skip")],
        "project/lib/src": side === "left"
          ? [file("a"), file("b"), dir("c")]
          : [file("a", 2), file("b", 1, 2), file("c"), file("d")],
        equal: [file("same")],
      };
      return { path, entries: tree[path] };
    }, async (side, entry) => entry.name === "b" ? side : "same",
    new AbortController().signal, (result) => updates.push(result));
  assert.equal(updates[0].differences.get("project"), "pending");
  const result = updates.at(-1);
  assert.equal(result.scanned, 4);
  assert.equal(result.count, 5);
  assert.equal(result.errors.size, 0);
  assert.deepEqual(Object.fromEntries(result.differences), { project: "nested", unique: "left" });
});

test("an unreadable folder stays visible and other folders still scan", async () => {
  const root = [dir("denied"), dir("changed")];
  let result;
  await compareDirectories(root, root, all, async (side, path) => {
    if (side === "right" && path === "denied") throw Error("permission denied");
    return { path, entries: side === "right" ? [file("new")] : [] };
  }, assert.fail, new AbortController().signal, (value) => { result = value; });
  assert.equal(result.differences.get("denied"), "incomplete");
  assert.match(result.errors.get("denied"), /permission denied/);
  assert.equal(result.differences.get("changed"), "nested");
  assert.equal(result.count, 1);
});

test("cancelled scans neither publish stale results nor start the next pair", async () => {
  const controller = new AbortController();
  const root = [dir("first"), dir("second")];
  const paths = [];
  const updates = [];
  await compareDirectories(root, root, all, async (_, path) => {
    paths.push(path);
    controller.abort();
    return { path, entries: [] };
  }, assert.fail, controller.signal, (value) => updates.push(value));
  assert.deepEqual(paths, ["first", "first"]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].running, true);
});

test("content decides equality regardless of timestamps, empty files need no reads", async () => {
  const left = [file("empty", 0), file("same"), file("different"), file("unreadable")];
  const right = [file("empty", 0, 5), file("same", 1, 2), file("different"), file("unreadable")];
  let result;
  const reads = [];
  await compareDirectories(left, right, all, assert.fail, async (side, entry) => {
    reads.push(entry.name);
    if (entry.name === "unreadable") throw Error("read failed");
    return entry.name === "different" ? side : "same digest";
  }, new AbortController().signal, (value) => { result = value; });
  assert.equal(reads.includes("empty"), false);
  assert.equal(result.count, 1);
  assert.equal(result.checked, 2);
  assert.deepEqual(Object.fromEntries(result.differences), {
    different: "content", unreadable: "incomplete",
  });
});

test("returning to a parent restores both listings until refresh or mutation", () => {
  const cache = new ComparisonCache();
  const left = { path: "local", entries: [dir("local/a")] };
  const right = { path: "remote", entries: [dir("remote/a")] };
  cache.rememberParent(left, right);
  assert.equal(cache.takeParent("remote", "local"), undefined);
  assert.deepEqual(cache.takeParent("local", "remote"), [left, right]);
  assert.equal(cache.takeParent("local", "remote"), undefined);
  cache.rememberParent(left, right);
  cache.invalidate("remote/a/new");
  assert.equal(cache.takeParent("local", "remote"), undefined);
  cache.rememberParent(left, right);
  cache.clear();
  assert.equal(cache.takeParent("local", "remote"), undefined);
});

test("concurrent digest reads share work only for matching files until an invalidation", async () => {
  const cache = new ComparisonCache();
  const entry = file("a");
  let complete;
  const old = cache.digest("left", entry, () => new Promise(resolve => { complete = resolve; }));
  const unexpected = () => assert.fail("duplicate read");
  assert.equal(cache.digest("left", entry, unexpected), old);
  assert.equal(await cache.digest("right", entry, async () => "other side"), "other side");
  assert.equal(await cache.digest("left", file("a", 3), async () => "changed"), "changed");
  cache.invalidate(entry.path);
  let finish;
  const fresh = cache.digest("left", entry, () => new Promise(resolve => { finish = resolve; }));
  complete("old");
  await old;
  assert.equal(cache.digest("left", entry, unexpected), fresh);
  finish("fresh");
  assert.equal(await fresh, "fresh");
  assert.equal(await cache.digest("left", entry, async () => "later"), "later");
  await assert.rejects(cache.digest("left", entry, async () => { throw Error("read failed"); }));
  assert.equal(await cache.digest("left", entry, async () => "retry"), "retry");
});
