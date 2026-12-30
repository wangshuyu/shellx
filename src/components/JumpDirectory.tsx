import { TreeIcon } from "./TreeIcon";
import { sidebarConnection } from "../sidebarConnection";
import { promptForm } from "./Prompt";
import { directSession, jumpAssetKey, favoriteGatewayId, favoriteNames } from "../jumpDirect";
import type { SessionConfig } from "../types";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";

import { loadAuthorizationTree, searchJumpAssets, type Asset, type Branch, type TreePage } from "../jumpTree";
type Account = { id?: string; username?: string; alias?: string; name?: string };
export type JumpSession = Asset & { protocol: string; account: string; accountId: string };

export type Gateway = {
  favoriteAssetKey?: string;
  reopenAsset?: { key: string };
  deferred?: boolean; apiId?: string; web?: boolean;
  config: SessionConfig; profile: string; origin: string; temporary: boolean; test: boolean;
};

export interface JumpControls {
  setDirectPrompt: (visible: boolean) => void;
  beginSSH: (key: string, name: string) => AbortController | undefined;
  openSSH: (session: SessionConfig, request: AbortController) => Promise<boolean | undefined>;
  gateway: Gateway;
  open: (s: JumpSession) => void;
  authenticate: (keepTab?: boolean) => void;
  active: string | null;
}

export function useJumpDirectory(jump: JumpControls | undefined, keyword: string, favorites: Set<string>, star: (key: string) => ReactNode,
  saved: { sessions: SessionConfig[]; onConnect: (session: SessionConfig, key: string) => void;
    names: Record<string,string>; saveNames: (names: Record<string,string>) => void }) {
  const gateway = jump?.gateway;
  const config = gateway?.config;
  const { origin, profile, apiId, web } = gateway ?? {};
  const pending = useRef<{asset?:Asset; manual:boolean; direct:boolean; ticket?:AbortController} | undefined>(undefined);
  const cacheKey = {profile:config?.id, origin, username:config?.username};
  const request = useRef(0);
  const requestedFavorite = useRef<string | undefined>(undefined);
  const [directory, setDirectory] = useState<{ profile?: string; assets: Asset[] }>();
  const assets = directory?.profile === profile ? directory?.assets ?? [] : [];
  const setAssets = (assets: Asset[]) => setDirectory({ profile, assets });
  const [tree,setTree]=useState<Branch>();
  const [opened,setOpened]=useState<Record<string,boolean>>({});
  const [loadingAsset, setLoadingAsset] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(apiId ? "点击刷新加载资产" : web ? "网页登录后刷新目录" : "等待 API 登录");
  const [choice, choose] = useState<{asset: Asset; protocol: string; accounts: Account[]}>();

  const [refreshStatus, setRefreshStatus] = useState("");
  useEffect(() => {
    if (!refreshStatus) return;
    const timer = setTimeout(() => setRefreshStatus(""), 3500);
    return () => clearTimeout(timer);
  }, [refreshStatus]);

  async function load(asset?: Asset, manual = false, direct = false, ticket?: AbortController): Promise<void> {
    if (!jump || !config || !gateway) return;
    const gatewayId = gateway.test ? gateway.profile : config.id || gateway.profile;
    if (direct && asset) {
      ticket ??= jump.beginSSH(jumpAssetKey(gatewayId, asset), asset.name || asset.address);
      if (!ticket || ticket.signal.aborted) return;
    }
    if (!apiId && !web) {
      pending.current?.ticket?.abort();
      pending.current = {asset, manual, direct, ticket};
      if (manual) setRefreshStatus("登录后将刷新资产");
      jump.authenticate(!!ticket);
      return;
    }
    let opened = false;
    const seq = ++request.current;
    setRefreshStatus(manual ? "正在刷新资产…" : "");
    setLoadingAsset(asset ? asset.name || asset.address || "资产" : "");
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
            }, apiId ? 3 : 1);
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
        const key = requestedFavorite.current;
        if (key) {
          requestedFavorite.current = undefined;
          const target = data.assets.find(a => favoriteKey(a) === key);
          if (!target) return setMessage("当前授权目录中未找到该资产");
          return load(target, false, !target.windows);
        }
        if (manual) setRefreshStatus(`已刷新 · 共 ${data.assets.length} 项资产`);
        if (!data.assets.length) setMessage("当前组织暂无授权资产");
        return;
      }
      if (ticket) {
        if (ticket.signal.aborted) return;
        if (!data.protocols.includes("ssh")) return setMessage("该资产未授权 SSH");
        const accounts = [...new Set(data.accounts.map(a => a.username?.trim()).filter(
          (name): name is string => !!name && !name.startsWith("@")
        ))];
        jump.setDirectPrompt(true);
        let account = accounts[0];
        if (accounts.length !== 1) {
          const form = await promptForm("选择资产账号", <>
            <div>{asset.name} · {asset.address}</div>
            <small>通过 {config.username}@{config.host}:{config.jump?.sshPort ?? 2222} 连接</small>
            <label>资产账号
              {accounts.length ? <select name="account" required>
                {accounts.map(name => <option key={name}>{name}</option>)}
              </select> : <input name="account" required placeholder="输入授权的资产用户名" />}
            </label>
          </>, ["连接"], ticket.signal);
          if (!form || seq !== request.current) return;
          account = String(form.get("account") ?? "");
        }
        try {
          opened = !!(await jump.openSSH(directSession(config, asset, account), ticket));
        } catch (error) {
          setMessage(String(error));
        }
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

      if (!web) requestedFavorite.current = undefined;
      setMessage(apiId ? String(error) : /工作台未就绪|请先登录|目录请求超时/.test(String(error))
        ? "等待工作台登录。若显示证书警告，请先联系管理员核验证书。"
        : "请在工作台登录后刷新目录，或检查资产权限");
    } finally {
      if (ticket) {
        jump.setDirectPrompt(false);
        if (!opened) ticket.abort();
      }
      if (seq === request.current) {
        setLoadingAsset("");
        setBusy(false);
      }
    }
  }

  function connect(asset: Asset, protocol: string, account?: Account) {
    choose(undefined);
    const manual = account?.alias?.startsWith("@");
    jump?.open({...asset, org: asset.org || "", protocol, account: manual ? "" : account?.username || account?.name || "",
      accountId: manual ? account?.alias || "" : account?.id || account?.alias || ""});
  }

  useEffect(() => () => pending.current?.ticket?.abort(), [profile]);

  useEffect(() => {
    pending.current?.ticket?.abort();
    pending.current = undefined;
    requestedFavorite.current = gateway?.favoriteAssetKey;
    setRefreshStatus("");
    setLoadingAsset("");
    setAssets([]);
    setTree(undefined);
    setBusy(false);
    choose(undefined);
    setOpened({});
    setMessage("");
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
    if (gateway?.reopenAsset) requestedFavorite.current = gateway.reopenAsset.key;
  }, [gateway?.reopenAsset]);

  useEffect(() => {
    if (!config || (!web && !apiId)) return;
    if (apiId && pending.current) {
      const timer = setTimeout(() => {
        const action = pending.current;
        pending.current = undefined;
        void load(action?.asset, action?.manual, action?.direct, action?.ticket);
      }, 0);
      return () => { request.current++; clearTimeout(timer); };
    }
    if (web) { pending.current?.ticket?.abort(); pending.current = undefined; setAssets([]); setTree(undefined); }
    if (!requestedFavorite.current && config.jump?.autoSync === false) return () => { request.current++; };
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
  }, [profile, apiId, web, gateway?.reopenAsset]);

  const query = useDeferredValue(keyword).trim().toLowerCase();
  const matches = (value:string) => value.toLowerCase().includes(query);
  const showAll = !query || (config && [config.host, config.name, config.group].some(matches));
  const filtered = useMemo(() => showAll ? assets : searchJumpAssets(assets, tree, query), [assets, tree, query, showAll]);
  const favoriteKey = (a: Asset) => "asset:" + jumpAssetKey(config?.id || "", a);
  const canFavorite = config?.id && !gateway?.test;
  const live = useMemo(() => {
    const found = new Map<string, Asset>();
    if (canFavorite && favorites.size) for (const asset of assets) {
      const key = favoriteKey(asset);
      if (favorites.has(key)) found.set(key, asset);
    }
    return found;
  }, [assets, config?.id, canFavorite, favorites]);
  useEffect(() => {
    const names = favoriteNames(favorites, saved.names, live);
    if (Object.keys(names).length !== Object.keys(saved.names).length ||
        Object.keys(names).some(key => names[key] !== saved.names[key])) saved.saveNames(names);
  }, [favorites, directory, profile, saved.names]);
  const assetRow = (a:Asset,depth:number, shortcut = false) => <div className="favorite-row" key={shortcut ? favoriteKey(a) : a.id}>
      <button style={{paddingLeft:shortcut ? 26 : 48 + depth*14}} disabled={busy}
        className={`jump-row session-item ${jump?.active===a.id?"active":""}`}
        {...sidebarConnection(a.name+" · "+a.address, () => load(a, false, !a.windows))}>
        <TreeIcon kind={a.windows ? "monitor" : "ssh"} />
        <span className={shortcut ? "session-name" : "jump-asset-name"}>{a.name || a.address}</span>
      </button>
      {canFavorite && star(favoriteKey(a))}
    </div>;
  function renderBranch(branch:Branch,depth:number):ReactNode {
    return <>
      {branch.children.map(folder=>{
        const isOpen=opened[folder.key] ?? depth === 0;
        const Arrow=isOpen ? ChevronDown : ChevronRight;
        return <div key={folder.key}>
          <button className="jump-row jump-folder" style={{paddingLeft:32+depth*14}}
            aria-expanded={isOpen} title={folder.name} onClick={()=>setOpened(prev=>({...prev,[folder.key]:!isOpen}))}>
            <Arrow size={13} color="var(--text-secondary)"/>
            <TreeIcon kind={isOpen ? "openFolder" : "folder"} />
            <span>{folder.name}</span><small className="group-count">{folder.count}</small>
          </button>
          {isOpen && renderBranch(folder,depth+1)}
        </div>;
      })}
      {branch.assets.map(a=>assetRow(a,depth))}
    </>;
  }
  const rows = tree && showAll ? renderBranch(tree,0) : filtered.map(a=>assetRow(a,0));
  const status = message || refreshStatus;
  const notice = status && <div role="status" className="sidebar-notice">
    <span>{status}</span>
    <button className="icon-btn" aria-label="关闭提示" onClick={()=>{setMessage("");setRefreshStatus("");}}>×</button>
  </div>;
  const accountDialog = choice && <div className="modal-backdrop">
    <div className="modal" role="dialog" aria-modal="true" aria-label="选择账号" style={{width:360}}>
      <div className="modal-header">选择账号 · {choice.protocol.toUpperCase()}</div>
      <div className="modal-body">
        {choice.accounts.map((a,i)=><button key={i} className="jump-row" onClick={()=>connect(choice.asset,choice.protocol,a)}>{a.name || a.username || a.alias}</button>)}
      </div>
      <div className="modal-footer"><button className="btn" onClick={()=>choose(undefined)}>取消</button></div>
    </div>
  </div>;
  const favoriteRows = new Map<string, ReactNode>();
  for (const key of favorites) {
    const id = favoriteGatewayId(key);
    if (!id) continue;
    const asset = live.get(key);
    if (asset) {
      favoriteRows.set(key, assetRow(asset, 0, true));
      continue;
    }
    const owner = saved.sessions.find(s => s.protocol === "jumpserver" && s.id === id);
    if (!owner) continue;
    const current = canFavorite && config.id === id;
    const label = saved.names[key] || owner.name + " · 收藏资产";
    favoriteRows.set(key, <div className="favorite-row" key={key}>
      <button className="jump-row session-item" style={{paddingLeft:26}} disabled={!!current && busy}
        {...sidebarConnection(label + " · " + owner.name, () => {
          if (!current) return saved.onConnect(owner, key);
          requestedFavorite.current = key;
          void load();
        })}>
        <TreeIcon kind="ssh" />
        <span className="session-name">{label}</span>
      </button>
      {star(key)}
    </div>);
  }
  return {favoriteRows, rows, notice, accountDialog, busy, refreshing: busy && !loadingAsset,
    refresh:()=>load(undefined, true), count:filtered.length};
}
