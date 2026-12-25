import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Gateway } from "./JumpDirectory";
import { JumpServerPane } from "./JumpServerPane";

type Props = {
  active: boolean;
  hidden: boolean;
  gateway: Gateway;
  hasAssets: boolean;
  change: (update: Partial<Gateway>) => void;
};

export function JumpHome({active, hidden, gateway, hasAssets, change}: Props) {
  const {config, origin, apiId, web} = gateway;
  const [password, setPassword] = useState(config.password || "");
  const [cert, setCert] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const pending = useRef(false);

  async function login(approved?: string) {
    if (pending.current || !password) return;
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      const id = await invoke<string>("jump_login", {origin, username:config.username, password, approved});
      if (!mounted.current) {
        await invoke("jump_logout", {apiId:id});
        return;
      }
      setCert("");
      setPassword("");
      change({apiId:id});
    } catch (e) {
      const reason = String(e);
      if (/^CERT:[A-F0-9]{64}$/.test(reason)) setCert(reason.slice(5));
      else { setCert(""); setError(reason); }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    const timer = setTimeout(() => {
      if (!gateway.deferred && config.jump?.autoLogin && password && !apiId && !web) void login();
    }, 0);
    return () => { mounted.current = false; clearTimeout(timer); };
  }, [gateway.deferred]);

  useEffect(() => () => {
    if (apiId) void invoke("jump_logout", {apiId}).catch(console.error);
  }, [apiId]);

  if (web) return <JumpServerPane gateway={gateway} active={active} hidden={hidden} />;
  // Keep the login lifecycle mounted while the directory and asset tabs use it.
  if (gateway.deferred || apiId || !active || hidden) return null;
  return <div style={{display:"grid",placeItems:"center",flex:1,overflow:"auto"}}>
    <div style={{width:"min(430px,90%)",display:"grid",gap:14,padding:20}}>
      <div style={{color:"var(--text-secondary)"}}>JumpServer · {origin}</div>
      <strong style={{fontSize:17}}>{cert ? "核对服务器证书" : "API 登录"}</strong>
      <div>账号　{config.username}</div>
      {cert ? <>
          <div>系统不信任此证书。请向管理员独立核对 SHA-256 指纹，一致后再继续。仅此站点在 ShellX 中生效。</div>
          <code style={{overflowWrap:"anywhere",userSelect:"text"}}>{cert}</code>
          <button className="btn btn-primary" disabled={busy} onClick={()=>login(cert)}>{busy?"正在验证…":"指纹已核对，信任并登录"}</button>
          <button className="btn" disabled={busy} onClick={()=>{setCert("");setPassword("");}}>取消</button>
        </> : <>
          <div className="form-field">
            <input type="password" autoComplete="off" placeholder="堡垒机密码" value={password}
              disabled={busy} onChange={e=>setPassword(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")void login();}}/>
          </div>
          <button className="btn btn-primary" disabled={busy || !password} onClick={()=>login()}>{busy?"正在登录…":"登录并读取资产"}</button>
        </>}
      {error && <div role="alert" className="sftp-error">{error}</div>}
      {!cert && !hasAssets && <button className="btn" disabled={busy} onClick={()=>change({web:true,apiId:undefined})}>使用网页登录（MFA / 验证码）</button>}
    </div>
  </div>;
}
