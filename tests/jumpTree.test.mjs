import assert from "node:assert/strict";
import test from "node:test";
import {loadAuthorizationTree} from "../src/jumpTree.ts";

const node = (id,name) => ({id,name,meta:{type:"node"}});
const assets = Array.from({length:60},(_,i)=>({id:String(i),name:"host-"+i}));
test("authorization tree groups 58 hosts and retains two outside the tree",async()=>{
  const rows={
    root:[node("1","DEFAULT (58)")],
    "1":[node("1:1","联通"),node("1:2","银基")],
    "1:1":[node("1:1:1","Linux"),node("1:1:2","windows")],
    "1:2":[node("1:2:1","Linux"),node("1:2:2","windows")],
    "1:1:1":assets.slice(0,24),"1:1:2":assets.slice(24,37),
    "1:2:1":assets.slice(37,44),"1:2:2":assets.slice(44,58)
  };
  const tree=await loadAuthorizationTree(assets,async q=>({results:rows[new URLSearchParams(q).get("parent_key") || "root"]}));
  assert.equal(tree.count,60);
  assert.deepEqual(tree.children.map(f=>f.name),["联通","银基","其他授权资产"]);
  assert.deepEqual(tree.children.map(f=>f.count),[37,21,2]);
  assert.deepEqual(tree.children.flatMap(f=>f.children.map(c=>c.count)),[24,13,7,14]);
});
test("only the root DEFAULT is hidden and direct assets survive",async()=>{
  const rows={root:[node("a","Default"),node("b","Other")],a:[assets[0]],b:[node("c","DEFAULT")],c:[assets[1]]};
  const tree=await loadAuthorizationTree(assets.slice(0,2),async q=>({results:rows[new URLSearchParams(q).get("parent_key") || "root"]}));
  assert.deepEqual(tree.assets,[assets[0]]);
  assert.equal(tree.children[0].name,"Other");
  assert.equal(tree.children[0].children[0].name,"DEFAULT");
  assert.equal(tree.count,2);
});
test("node cursor and asset pages preserve repeated mounts without double counting",async()=>{
  const tree=await loadAuthorizationTree(assets.slice(0,2),async q=>{
    const p=new URLSearchParams(q);
    if (!p.has("parent_key")) return p.has("node_cursor") ? {results:[node("b","B")]} :
      {results:[node("a","A")],node_pagination:{has_more:true,next:"?node_cursor=2"}};
    if (p.get("parent_key")==="b") return {results:[assets[0]]};
    if (!p.has("asset_offset")) return {results:[],node_pagination:{has_more:false}};
    if (p.get("asset_offset")==="0") return {results:[assets[0]],asset_pagination:{has_more:true,next_offset:1}};
    return {results:[{id:"ref",meta:{type:"asset",data:{id:"1"}}}]};
  });
  assert.equal(tree.count,2);
  assert.deepEqual(tree.children.map(f=>f.count),[2,1]);
});
test("unusable authorization tree allows fallback to the asset list",async()=>{
  await assert.rejects(loadAuthorizationTree(assets,async()=>({results:[]})),/未匹配/);
});

test("unified search finds nested folders, IPs and names even when collapsed", async () => {
  const {searchJumpAssets} = await import("../src/jumpTree.ts");
  const servers = [{id:"a",name:"Publish",address:"192.168.3.198"},{id:"b",name:"Other",address:"192.168.3.199"}];
  const rows = {root:[node("1","联通")],"1":[node("2","Windows")],"2":[servers[0]]};
  const tree = await loadAuthorizationTree(servers,async q=>({results:rows[new URLSearchParams(q).get("parent_key") || "root"]}));
  for (const q of ["windows","联通","198","PUBLISH"]) {
    assert.deepEqual(searchJumpAssets(servers,tree,q),[servers[0]]);
  }
  assert.deepEqual(searchJumpAssets(servers,tree,""),servers);
  assert.deepEqual(searchJumpAssets(servers,tree,"199"),[servers[1]]);
});
