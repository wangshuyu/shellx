import assert from "node:assert/strict";
import test from "node:test";
import { directSession, jumpAssetKey, favoriteGatewayId, favoriteNames } from "../src/jumpDirect.ts";

const route = Object.freeze({ id:"gateway", protocol:"jumpserver", host:"gateway.example", port:443, jump:{sshPort:2223},
  username:"alice", authType:"password", password:"test", defaultMode:"sftp" });
const asset = { name:"linux", address:"192.0.2.8" };

test("direct SSH targets the saved gateway and leaves its profile intact", () => {
  const s = directSession(route, asset, "ubuntu");
  assert.equal(s.username, "alice@ubuntu@192.0.2.8");
  assert.equal(s.host, route.host);
  assert.equal(s.port, 2223);
  assert.equal(s.protocol, "ssh");
  assert.equal(s.password, route.password);
  assert.equal(directSession({...route,jump:{}}, asset, "ubuntu").port, 2222);
  assert.throws(() => directSession({...route,protocol:"ssh"}, asset, "ubuntu"));
  assert.equal(s.defaultMode, "shell");
  assert.equal(s.id, "");
  assert.equal(route.username, "alice");
});

test("reject ambiguous direct login fields", () => {
  for (const account of ["", "a@b", "a#b", "a b"]) {
    assert.throws(() => directSession(route, asset, account));
  }
  assert.throws(() => directSession(route, {...asset,address:""}, "ubuntu"));
});

test("SSH tabs follow the asset within its gateway and organization", () => {
  const a = { ...asset, id:"one", org:"east" };
  const key = jumpAssetKey("gateway", a);
  assert.equal(key, jumpAssetKey("gateway", {...a, name:"renamed"}));
  assert.notEqual(key, jumpAssetKey("other", a));
  assert.notEqual(key, jumpAssetKey("gateway", {...a, org:"west"}));
  assert.notEqual(key, jumpAssetKey("gateway", {...a, id:"two"}));
});

import { reuseNoticeFilter } from "../src/jumpDirect.ts";
test("only hide the initial KoKo reuse line across every UTF-8 packet boundary", () => {
  const notice = "复用SSH连接（root@192.0.2.1）[连接数量: 1]\r\n";
  const rest = "Last login: today\r\n" + notice;
  const input = Buffer.from(notice + rest);
  for (let i = 0; i <= input.length; i++) {
    const f = reuseNoticeFilter();
    assert.deepEqual(Buffer.concat([f.push(input.subarray(0,i)), f.push(input.subarray(i)), f.flush()]), Buffer.from(rest));
  }
});
test("preserve unrelated output and incomplete login lines", () => {
  for (const text of ["Password: ", "复用SSH连接失败\r\n", "复用SSH连接", "Last login\r\n"]) {
    const f = reuseNoticeFilter();
    assert.deepEqual(Buffer.concat([f.push(Buffer.from(text)), f.flush()]), Buffer.from(text));
  }
});

test("favorite labels survive disconnect and gateway switches until unstarred", () => {
  const host = { ...asset, id:"42", org:"org" };
  const key = "asset:" + jumpAssetKey("one", host);
  const other = "asset:" + jumpAssetKey("two", host);
  const keys = new Set([key, other, "session:local"]);
  const first = favoriteNames(keys, {}, new Map([[key, host]]));
  assert.deepEqual(first, {[key]: "linux"});
  assert.deepEqual(favoriteNames(keys, first, new Map()), first);
  const next = favoriteNames(keys, first, new Map([[other, {...host, name:"other"}]]));
  assert.deepEqual(next, {[key]:"linux", [other]:"other"});
  assert.equal(favoriteGatewayId(key), "one");
  assert.equal(favoriteGatewayId(other), "two");
  assert.equal(favoriteGatewayId("asset:bad"), undefined);
  keys.delete(key);
  assert.deepEqual(favoriteNames(keys, next, new Map()), {[other]:"other"});
});
