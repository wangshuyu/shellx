import assert from "node:assert/strict";
import test from "node:test";
import { scanDirectory } from "../src/directoryScan.ts";
import { rowIndex, selectedRows } from "../src/fileRows.ts";
import { api } from "../src/api.ts";
import { DirectoryCache } from "../src/directoryCache.ts";
import { applyProgress, finishGroup, indexGroup, removeTransferFile, transferWindow, rowHeight } from "../src/transferQueue.ts";
import { terminalOutput } from "../src/terminalOutput.ts";
import { loadAuthorizationTree, searchJumpAssets } from "../src/jumpTree.ts";

test("10k transfers keep accurate totals, failed jobs and a bounded number of visible rows", () => {
  const children = Array.from({length: 10000}, (_, i) => ({
    transferId: String(i), total: 11, transferred: 0, waiting: true, done: false,
  }));
  const group = indexGroup({ id: "batch", children, done: false });
  const updates = new Map(children.map(file => [file.transferId, { done: true }]));
  updates.set("9999", { done: true, transferred: 3, error: "failed" });
  const changed = applyProgress(group, updates);
  assert.equal(group.summary.started, 0);
  assert.equal(changed.summary.started, 10000);
  const done = finishGroup(changed, "failed");
  assert.equal(done.summary.finished, 9999);
  assert.equal(done.summary.sent, 9999 * 11 + 3);
  assert.equal(done.children.length, 501);
  assert.equal(done.archived.count, 9499);
  assert.equal(done.children.at(-1).error, "failed");
  assert.equal(done.index, undefined);
  assert.equal(applyProgress(done, updates), done);
  for (const offset of [-300, 0, 200000, 319800, 999999]) {
    const {first, last, before, after} = transferWindow(offset, 200, children.length);
    assert.ok(first >= 0 && last <= 10000 && last >= first && last - first <= 20);
    assert.equal(before + after + (last - first) * rowHeight, 10000 * rowHeight);
  }
});

test("terminal channel keeps packet order, returns credit after parsing and flushes on close", () => {
  const events = [], callbacks = [], credits = [];
  let active = false;
  const output = terminalOutput((data, done) => {
    events.push([data.length, data[0], data.at(-1)]);
    callbacks.push(done);
  }, () => active, reason => events.push(reason));
  const send = (n, byte) => output.receive(new Uint8Array(n).fill(byte).buffer, value => credits.push(value));
  send(65536, 1);
  assert.deepEqual(events, []);
  send(65536, 2);
  assert.deepEqual(credits, []);
  callbacks.shift()();
  assert.deepEqual(credits, [131072]);
  send(2, 3);
  active = true;
  send(2, 4);
  active = false;
  send(1, 5);
  output.receive({ reason: "closed" }, () => {});
  assert.deepEqual(events, [[131072,1,2],[4,3,4],[1,5,5],"closed"]);
  output.dispose();
  send(1, 6);
  output.flush();
  assert.equal(events.length, 4);
});

test("directory cache coalesces requests, expires entries and discards superseded replies", async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const cache = new DirectoryCache();
  let complete;
  const old = cache.read("a", () => new Promise(resolve => { complete = resolve; }));
  const unexpected = () => assert.fail("unexpected read");
  assert.equal(cache.read("a", unexpected), old);
  const listing = { path: "a", entries: [] };
  await cache.read("a", async () => listing, false);
  complete({ path: "stale", entries: [] });
  await old;
  assert.equal(await cache.read("a", unexpected), listing);
  now += 5001;
  const fresh = { path: "new", entries: [] };
  assert.equal(await cache.read("a", async () => fresh), fresh);
  for (let i = 0; i < 12; i++) await cache.read("dir" + i, async () => listing);
  assert.equal(await cache.read("a", async () => listing), listing);
  await assert.rejects(cache.read("err", async () => { throw Error("offline"); }));
  assert.equal(await cache.read("err", async () => fresh), fresh);
});

test("jump directory fetches at most three branches and keeps stable order with duplicate rows", async () => {
  const assets = ["a","b","c","d"].map(id => ({id, name: "Host-" + id, address: id}));
  let active = 0, peak = 0;
  const tree = await loadAuthorizationTree(assets, async query => {
    const id = new URLSearchParams(query).get("parent_key");
    if (!id) return {results: assets.map(a => ({id:a.id, isParent:true, name:"Folder-" + a.id}))};
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, id === "a" ? 8 : 0));
    active--;
    return {results: [{id}, {id}]};
  });
  assert.equal(peak, 3);
  assert.deepEqual(tree.children.map(b => b.key), ["a","b","c","d"]);
  assert.ok(tree.children.every(b => b.assets.length === 1));
  assert.deepEqual(searchJumpAssets(assets, tree, "folder-C"), [assets[2]]);
  assert.deepEqual(searchJumpAssets(assets, tree, "Host-B"), [assets[1]]);
});

test("concurrent settings reads share work, but a write invalidates any outstanding read", async t => {
  let reads = 0;
  globalThis.window = { __TAURI_INTERNALS__: { async invoke(name) {
    if (name === "get_app_settings") return ++reads;
  } } };
  t.after(() => { delete globalThis.window; });
  const first = api.getAppSettings();
  assert.equal(api.getAppSettings(), first);
  const save = api.patchAppSettings({ terminalScrollback: 5000 });
  const second = api.getAppSettings();
  await save;
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.equal(await api.getAppSettings(), 3);
});



test("recursive search and stats share listings and stop scheduling work after cancellation", async () => {
  const folder = name => ({ name, path: "/" + name, isDir: true });
  const data = { "/": [folder("a"), folder("b")], "/a": [{name:"LOG", path:"/a/LOG", size:5}] };
  let calls = 0, result;
  const list = async path => {
    calls++;
    if (!data[path]) throw Error("unavailable");
    return {path, entries: data[path]};
  };
  const controller = new AbortController();
  await scanDirectory("/", "log", list, 3, controller.signal, value => result = value);
  assert.equal(calls, 3);
  assert.deepEqual(result, {directories:2, files:1, matches:1, skipped:1, bytes:5, paths:["/a/LOG"]});
  await scanDirectory("/", "", list, 1, controller.signal, () => controller.abort());
  assert.equal(calls, 4);
});

test("sparse and dense selections retain display order and drop missing paths", () => {
  const entries = Array.from({length: 2000}, (_, i) => ({path: "/folder/" + i}));
  assert.equal(rowIndex(entries, "/folder/999"), 999);
  assert.deepEqual(selectedRows(entries, new Set(["/folder/999", "/missing", "/folder/12"])),
    [entries[12], entries[999]]);
  const reversed = [...entries].reverse();
  assert.equal(rowIndex(reversed, "/folder/999"), 1000);
  assert.deepEqual(selectedRows(entries, new Set(reversed.map(e => e.path))), entries);
});

test("reconnect events flush pending terminal data in sequence", () => {
  const seen = [];
  const stream = terminalOutput((data, done) => { seen.push(data[0]); done(); },
    () => false, () => seen.push("closed"), active => seen.push(active));
  const send = packet => stream.receive(packet, () => {});
  send(Uint8Array.of(123).buffer);
  send({reconnecting:true});
  send({reconnecting:false});
  send(Uint8Array.of(44).buffer);
  send({reason:"exit"});
  assert.deepEqual(seen, [123, true, false, 44, "closed"]);
  stream.dispose();
});

test("removing visible transfers keeps archives and distinguishes file and batch errors", () => {
  const file = { total: 10, transferred: 10, done: true };
  const children = Array.from({ length: 502 }, (_, i) => ({ ...file, transferId: String(i) }));
  children.push({ ...file, transferId: "bad", error: "denied" });
  let group = finishGroup({ children });
  assert.equal(group.error, "denied");
  [group] = removeTransferFile(group, "bad");
  assert.equal(group.error, undefined);
  for (let i = 0; i < 500; i++) [group] = removeTransferFile(group, String(i));
  assert.equal(group.archived.count, 2);
  assert.equal(group.summary.sent, 20);
  assert.equal(removeTransferFile(finishGroup({ children }, "cancelled"), "bad")[0].error, "cancelled");
});

test("late progress cannot roll back a running file", () => {
  const group = indexGroup({ children: [{ transferId: "a", total: 100, transferred: 80 }] });
  assert.equal(applyProgress(group, new Map([["a", { transferred: 20 }]])).summary.sent, 80);
});

test("refresh leaves unrelated cached and pending directory reads intact", async () => {
  const cache = new DirectoryCache();
  const listing = { entries: [] };
  const unexpected = () => assert.fail("unrelated cache evicted");
  await cache.read("local:a", async () => listing);
  const pending = cache.read("remote:b", async () => listing);
  const refresh = cache.read("local:c", async () => listing, false);
  assert.equal(cache.read("remote:b", unexpected), pending);
  await refresh;
  assert.equal(await cache.read("local:a", unexpected), listing);
});
