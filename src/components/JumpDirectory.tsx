import type { SessionConfig } from "../types";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, Folder, FolderOpen, Monitor, Terminal } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { loadAuthorizationTree, searchJumpAssets, type Asset, type Branch, type TreePage } from "../jumpTree";
type Account = { id?: string; username?: string; alias?: string; name?: string };
export type JumpSession = Asset & { protocol: string; account: string; accountId: string };

export type Gateway = {
  deferred?: boolean; apiId?: string; web?: boolean;
  config: SessionConfig; profile: string; origin: string; temporary: boolean; test: boolean;
};

export interface JumpControls {
  gateway: Gateway;
  open: (s: JumpSession) => void;
  authenticate: () => void;
  home: () => void;
  active: string | null;
  logout?: () => void;
  useWeb?: () => void;
}

export function useJumpDirectory(jump: JumpControls | undefined, keyword: string) {
  const gateway = jump?.gateway;
  const config = gateway?.config;
  const { origin, profile, apiId, web } = gateway ?? {};
  const pending = useRef<{asset?:Asset; manual:boolean} | undefined>(undefined);
  const cacheKey = {profile:config?.id, origin, username:config?.username};
  const request = useRef(0);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [tree,setTree]=useState<Branch>();
  const [flat,setFlat]=useState(false);
  const [opened,setOpened]=useState<Record<string,boolean>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(apiId ? "点击刷新加载资产" : web ? "网页登录后刷新目录" : "等待 API 登录");
  const [choice, choose] = useState<{asset: Asset; protocol: string; accounts: Account[]}>();

  const [refreshStatus, setRefreshStatus] = useState("");
  useEffect(() => {
    if (!refreshStatus) return;
    const timer = setTimeout(() => setRefreshStatus(""), 3500);
    return () => clearTimeout(timer);
  }, [refreshStatus]);

  async function load(asset?: Asset, manual = false) {
    if (!jump || !config) return;
    if (!apiId && !web) {
      pending.current = {asset, manual};
      if (manual) setRefreshStatus("登录后将刷新资产");
      jump.authenticate();
      return;
    }
    const seq = ++request.current;
    setRefreshStatus("");
    setBusy(true);
    choose(undefined);
    setMessage("");
    try {
      const data = await invoke<{assets: Asset[]; accounts: Account[]; protocols: string[]; error?: boolean}>(
        apiId ? "jump_directory" : "jump_assets", {origin, apiId, id: asset?.id, org: asset?.org});
      if (seq !== request.current) return;
      if (data.error) throw Error();
      if (!asset) {
        let next: Branch | undefined;
        if (data.assets.length) {
          try {
            next = await loadAuthorizationTree(data.assets, tree => {
              if (seq !== request.current) throw Error("目录请求已取消");
              return invoke<TreePage>(apiId ? "jump_directory" : "jump_assets", {origin,apiId,tree});
            });
          } catch {
            if (seq === request.current) setMessage("授权树暂不可用，已显示全部资产");
          }
        }
        if (seq !== request.current) return;
        if (apiId && !gateway?.test && config.id && config.jump?.autoLogin) {
          void invoke("jump_cache", {...cacheKey,snapshot:{assets:data.assets,tree:next}}).catch(console.warn);
        }
        setTree(next);
        setAssets(data.assets);
        if (manual && next) setRefreshStatus(`已刷新 · 共 ${data.assets.length} 项资产`);
        if (!data.assets.length) setMessage("当前组织暂无授权资产");
        return;
      }
      const protocol = config.jump?.graphical === false && data.protocols.includes("ssh") ? "ssh" : data.protocols.includes("rdp") ? "rdp" :
        asset.windows ? "" : data.protocols.includes("ssh") ? "ssh" : "";
      if (!protocol) {
        setMessage(asset.windows ? "该资产未授权 RDP 图形连接" : "该资产没有可用的 RDP 或 SSH 协议");
        return;
      }
      if (data.accounts.length > 1) choose({asset, protocol, accounts:data.accounts});
      else connect(asset, protocol, data.accounts[0]);
    } catch (error) {
      if (seq !== request.current) return;

      if (manual) setRefreshStatus("刷新失败，请查看下方提示");
      setMessage(apiId ? String(error) : /工作台未就绪|请先登录|目录请求超时/.test(String(error))
        ? "等待工作台登录。若显示证书警告，请先联系管理员核验证书。"
        : "请在工作台登录后刷新目录，或检查资产权限");
    } finally { if (seq === request.current) setBusy(false); }
  }

  function connect(asset: Asset, protocol: string, account?: Account) {
    choose(undefined);
    const manual = account?.alias?.startsWith("@");
    jump?.open({...asset, org: asset.org || "", protocol, account: manual ? "" : account?.username || account?.name || "",
      accountId: manual ? account?.alias || "" : account?.id || account?.alias || ""});
  }

  useEffect(() => {
    pending.current = undefined;
    setRefreshStatus("");
    setAssets([]);
    setTree(undefined);
    setBusy(false);
    choose(undefined);
    setOpened({});
    setMessage("");
    setFlat(false);
    if (!gateway?.deferred || !jump) return;
    const seq = ++request.current;
    setBusy(true);
    void invoke<{assets:Asset[];tree?:Branch}>("jump_cache",cacheKey).catch(()=>null).then(saved=>{
      if (seq !== request.current) return;
      setBusy(false);
      if (!Array.isArray(saved?.assets)) { jump.authenticate(); return; }
      setAssets(saved.assets);
      setTree(saved.tree);
      if (!saved.assets.length) setMessage("缓存中暂无资产，请刷新目录");
    });
    return () => { request.current++; };
  }, [profile]);

  useEffect(() => {
    if (!config || (!web && !apiId)) return;
    if (apiId && pending.current) {
      const timer = setTimeout(() => {
        const action = pending.current;
        pending.current = undefined;
        void load(action?.asset, action?.manual);
      }, 0);
      return () => { request.current++; clearTimeout(timer); };
    }
    if (web) { pending.current = undefined; setAssets([]); setTree(undefined); }
    if (config.jump?.autoSync === false) return () => { request.current++; };
    if (!web) {
      const timer = apiId ? setTimeout(() => void load(), 0) : undefined;
      return () => { request.current++; clearTimeout(timer); };
    }
    let timer = setTimeout(() => void load(), 1800);
    const stop = listen<string>("jump-loaded", event => {
      if (event.payload !== profile) return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 450);
    });
    return () => { request.current++; clearTimeout(timer); void stop.then(fn => fn()); };
  }, [profile, apiId, web]);

  const query = keyword.trim().toLowerCase();
  const matches = (value:string) => value.toLowerCase().includes(query);
  const showAll = !query || (config && [config.host, config.name, config.group].some(matches));
  const filtered = showAll ? assets : searchJumpAssets(assets, tree, query);
  const assetRow = (a:Asset,depth:number) => <button style={{paddingLeft:48 + depth*14}} key={a.id} disabled={busy}
        className={`jump-row session-item ${jump?.active===a.id?"active":""}`}
        title={a.name+" · "+a.address} onClick={()=>load(a)}>
        {a.windows?<Monitor size={14} color="#4ba3ff"/>:<Terminal size={14} color="#39bd91"/>}
        <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{a.name || a.address}</span>
      </button>;
  function renderBranch(branch:Branch,depth:number):ReactNode {
    return <>
      {branch.children.map(folder=>{
        const isOpen=opened[folder.key] ?? depth === 0;
        const Icon=isOpen ? FolderOpen : Folder;
        const Arrow=isOpen ? ChevronDown : ChevronRight;
        return <div key={folder.key}>
          <button className="jump-row jump-folder" style={{paddingLeft:32+depth*14}}
            aria-expanded={isOpen} title={folder.name} onClick={()=>setOpened(prev=>({...prev,[folder.key]:!isOpen}))}>
            <Arrow size={13} color="var(--text-secondary)"/>
            <Icon size={14} color="#22b99a"/>
            <span>{folder.name}</span><small>({folder.count})</small>
          </button>
          {isOpen && renderBranch(folder,depth+1)}
        </div>;
      })}
      {branch.assets.map(a=>assetRow(a,depth))}
    </>;
  }
  const rows = tree && !flat && showAll ? renderBranch(tree,0) : filtered.map(a=>assetRow(a,0));
  const overlay = (message || choice) && <div style={{position:"absolute",bottom:8,left:8,right:8,maxHeight:"45%",overflowY:"auto",
      background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:6,boxShadow:"0 4px 16px #0003",fontSize:12}}>
      {message && <div role="status" style={{display:"flex",alignItems:"center",gap:6,padding:8}}>
        <span style={{flex:1,overflowWrap:"anywhere"}}>{message}</span>
        <button className="icon-btn" aria-label="关闭提示" onClick={()=>setMessage("")}>×</button>
      </div>}
      {choice && <div style={{padding:8}}>
        <div>选择账号 · {choice.protocol.toUpperCase()}</div>
        {choice.accounts.map((a,i)=><button key={i} className="jump-row" onClick={()=>connect(choice.asset,choice.protocol,a)}>{a.name || a.username || a.alias}</button>)}
        <button className="btn" onClick={()=>choose(undefined)}>取消</button>
      </div>}
    </div>;
  return {rows, overlay, busy, flat, toggleFlat:()=>setFlat(v=>!v),
    refreshStatus, refresh:()=>load(undefined, true), count:filtered.length, hasTree:!!tree};

}
