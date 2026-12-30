import assert from "node:assert/strict";
import test from "node:test";
import { createSessionTab, JUMP_ID, MANAGER_TAB_ID, SETTINGS_TAB_ID } from "../src/tabs/model.ts";
import { snapshot, rememberTabs, recentTitle } from "../src/tabs/history.ts";
import { planClose, tabItems } from "../src/tabs/tabItems.ts";
import { latencyLabel, measureLatency } from "../src/terminal/latency.ts";

const session = { id: "saved", name: "Test", protocol: "ssh", defaultMode: "shell",
  password: "not-for-history", passphrase: "secret", privateKeyPath: "private" };

test("closed tabs store only a reference and layout, never credentials or connection state", () => {
  const tab = createSessionTab(session);
  tab.split = { session, paneId: "old", ratio: 43, stacked: true, connectSeq: 9, status: "connected" };
  const saved = snapshot(tab, false);
  assert.deepEqual(saved, { kind: "session", id: session.id, protocol: "ssh",
    layout: {mode: "shell", splitView: false, split: {ratio: 43, stacked: true}} });
  const restored = createSessionTab({...session, password: "new"}, saved.layout);
  assert.equal(restored.session.password, "new");
  assert.notEqual(restored.tabId, tab.tabId);
  assert.notEqual(restored.split.paneId, tab.split.paneId);
  assert.equal(restored.split.ratio, 43);
  assert.equal(restored.split.status, "connecting");
  assert.equal(snapshot({...tab, preparing: new AbortController()}, true), undefined);
  assert.equal(snapshot({...tab, session:{...session,id:""}}, true), undefined);
  assert.equal(recentTitle(saved, []), undefined);
  assert.equal(recentTitle(saved, [{...session,protocol:"ftp"}]), undefined);
  assert.equal(recentTitle(saved, [{...session,name:"Edited"}]), "Edited · SSH 分屏");
});

test("FTP opens only file mode and mixed SSH/SFTP restores both panes", () => {
  const ftp = createSessionTab({...session, protocol:"ftp"});
  assert.equal(snapshot(ftp, true).layout.splitView, false);
  assert.equal(ftp.mode, "sftp");
  const ssh = createSessionTab(session);
  const restored = createSessionTab(session, snapshot(ssh,true).layout);
  assert.equal(restored.sftpActivated, true);
});

test("batch close excludes retained transfers and gateways and prioritizes the active tab", () => {
  const tabs = Array.from({length:15}, () => createSessionTab(session));
  const gateway = {config:{id:"gw",name:"jump"}, apiId:undefined, test:false};
  const items = tabItems({tabs, gateway, splitView:false, jumpSessions:[], jumpStatuses:new Map(),
    managerTabOpen:true,settingsTabOpen:true});
  const {closing,closed} = planClose(items,items.map(t=>t.id),new Set([tabs[2].tabId]),true);
  assert.ok(!closing.has(JUMP_ID) && !closing.has(tabs[2].tabId));
  assert.equal(closed.length, 16);
  const list = rememberTabs([],closed,tabs[0].tabId);
  assert.equal(list.length,10);
  assert.deepEqual(list.slice(0,3).map(e=>e.key), [tabs[0].tabId,SETTINGS_TAB_ID,MANAGER_TAB_ID]);
  assert.equal(rememberTabs(list,[closed[1]],null)[0].key,closed[1].key);
});

test("JumpServer history refers to the authorized asset without any account or ticket", () => {
  const asset = {id:"id", org:"org", name:"host", protocol:"rdp", accountId:"secret"};
  const items = tabItems({ tabs:[], jumpSessions:[asset], jumpStatuses:new Map(),
    gateway:{config:{id:"gw",password:"secret"}, apiId:"token"} });
  const target = items[0].history;
  assert.deepEqual(target, {kind:"gateway", id:"gw", assetName:"host", assetKey:'asset:["gw","org","id"]'});
  const direct = snapshot({...createSessionTab(session), jumpAssetKey:'["gw","org","id"]'},false);
  assert.equal(direct.assetKey,target.assetKey);
});

test("latency only polls after completion and drops replies for a hidden or closed tab", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const values = [];
  let finish, calls = 0;
  const stop = measureLatency(() => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  }, value => values.push(value));
  t.mock.timers.tick(20000);
  assert.equal(calls,1);
  finish(32);
  await new Promise(setImmediate);
  assert.deepEqual(values,[32]);
  t.mock.timers.tick(10000);
  assert.equal(calls,2);
  stop();
  finish(200);
  await new Promise(setImmediate);
  t.mock.timers.tick(30000);
  assert.equal(calls,2);
  assert.deepEqual(values,[32]);
  assert.deepEqual([undefined,null,0,12].map(latencyLabel),["测量中","—","<1 ms","12 ms"]);
});

test("cross-host splits restore by ID without retaining credentials or duplicating the primary", () => {
  const peer = { ...session, id: "second", password: "peer-secret" };
  const tab = createSessionTab(session);
  tab.split = { session: peer, stacked: false, ratio: 55, paneId: "old" };
  const { layout } = snapshot(tab, false);
  assert.deepEqual(layout.split, { sessionId: peer.id, stacked: false, ratio: 55 });
  assert.equal(createSessionTab(session, layout).split, undefined);
  assert.equal(createSessionTab(session, layout, session).split, undefined);
  const restored = createSessionTab(session, layout, { ...peer, password: "updated" });
  assert.equal(restored.split.session.password, "updated");
  assert.equal(restored.split.session.id, peer.id);
  assert.equal(restored.session.id, session.id);
});
