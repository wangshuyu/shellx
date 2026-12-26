import type { SessionConfig } from "./types";
import type { Asset } from "./jumpTree";

export function jumpAssetKey(gatewayId: string, asset: Asset): string {
  return JSON.stringify([gatewayId, asset.org, asset.id]);
}

export function favoriteGatewayId(key: string): string | undefined {
  if (!key.startsWith("asset:")) return;
  try {
    const parts = JSON.parse(key.slice(6));
    if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === "string") return parts[0];
  } catch { /* Ignore malformed settings. */ }
}

export function favoriteNames(keys: Set<string>, previous: Record<string,string>, live: Map<string,Asset>) {
  const names: Record<string,string> = {};
  for (const key of keys) {
    if (!key.startsWith("asset:")) continue;
    const asset = live.get(key);
    const name = asset?.name || asset?.address || previous[key];
    if (name) names[key] = name;
  }
  return names;
}

export function directSession(gateway: SessionConfig, asset: Asset, account: string): SessionConfig {
  const parts = [gateway.username.trim(), account.trim(), asset.address.trim()];
  if (gateway.protocol !== "jumpserver" || parts.some(part => !part || /[@#\s]/.test(part))) {
    throw new Error("直连需要有效的 SSH 用户名、资产账号和地址，含 @、# 或空白时请使用网页连接。");
  }
  // A temporary session must never update the saved gateway credentials.
  return {
    protocol: "ssh",
    jumpDirect: true,
    host: gateway.host,
    port: gateway.jump?.sshPort ?? 2222,
    group: gateway.group,
    authType: "password",
    password: gateway.password,
    id: "",
    name: asset.name || asset.address,
    username: parts.join("@"),
    defaultMode: "shell",
  };
}

// KoKo may split its first line across packets, even inside a UTF-8 character.
export function reuseNoticeFilter() {
  const prefix = new TextEncoder().encode("复用SSH连接");
  let pending = new Uint8Array();
  let done = false;
  function flush() {
    done = true;
    const result = pending;
    pending = new Uint8Array();
    return result;
  }
  return {
    flush,
    push(bytes: Uint8Array) {
      if (done) return bytes;
      const data = new Uint8Array(pending.length + bytes.length);
      data.set(pending);
      data.set(bytes, pending.length);
      pending = data;
      if (prefix.some((byte, i) => i < data.length && byte !== data[i])) return flush();
      const end = data.indexOf(10);
      if (end < 0) return data.length > 1024 ? flush() : new Uint8Array();
      const line = new TextDecoder().decode(data.subarray(0, end));
      const original = flush();
      return /^复用SSH连接\s*[（(][^\r\n]+@[^\r\n]+[）)]\s*\[连接数量[:：]\s*\d+\]\r?$/.test(line)
        ? original.subarray(end + 1) : original;
    },
  };
}
