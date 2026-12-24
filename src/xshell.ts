import type { SessionConfig } from "./types";

export function parseXshell(path: string, bytes: Uint8Array): SessionConfig {
  const utf16 = (bytes[0] === 255 && bytes[1] === 254) || bytes[1] === 0;
  let text: string;
  try {
    text = new TextDecoder(utf16 ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("gb18030").decode(bytes);
  }
  const fields = new Map<string, string>();
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      section = header[1].toLowerCase();
      continue;
    }
    const m = /^\s*(host|port|protocol|username|user|group)\s*=\s*(.*?)\s*$/i.exec(line);
    if (m && ["connection", "connection:authentication", "session", ""].includes(section))
      fields.set(m[1].toLowerCase(), m[2]);
  }
  const isXfp = /\.xfp$/i.test(path);
  const host = fields.get("host") || "";
  const rawProto = (fields.get("protocol") || (isXfp ? "SFTP" : "SSH")).toUpperCase();
  let protocol: "ssh" | "ftp";
  let defaultMode: "shell" | "sftp";
  if (rawProto === "FTP" || (isXfp && rawProto === "1")) {
    protocol = "ftp";
    defaultMode = "sftp";
  } else if (["SSH", "SSH2", "SFTP"].includes(rawProto) || (isXfp && rawProto === "0")) {
    protocol = "ssh";
    defaultMode = isXfp || rawProto === "SFTP" ? "sftp" : "shell";
  } else {
    throw Error("仅支持有效的 SSH / SFTP / FTP 配置");
  }
  const port = Number(fields.get("port") || (protocol === "ftp" ? 21 : 22));
  if (
    !host ||
    /[\s\x00-\x1f]/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw Error("仅支持有效的 SSH / SFTP / FTP 配置");
  const parts = path.split(/[\\/]/);
  const name = parts.pop()!.replace(/\.(xsh|xfp)$/i, "");
  return {
    id: "",
    name: name || host,
    group: fields.get("group") || parts.at(-1) || (isXfp ? "Xftp" : "Xshell"),
    host,
    port,
    protocol,
    username: fields.get("username") || fields.get("user") || "",
    authType: "password",
    defaultMode,
  };
}
