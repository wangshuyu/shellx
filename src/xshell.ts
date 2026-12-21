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
  const host = fields.get("host") || "";
  const port = Number(fields.get("port") || 22);
  const protocol = (fields.get("protocol") || "SSH").toUpperCase();
  if (
    !["SSH", "SSH2", "SFTP"].includes(protocol) ||
    !host ||
    /[\s\x00-\x1f]/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw Error("仅支持有效的 SSH / SFTP 配置");
  const parts = path.split(/[\\/]/);
  const name = parts.pop()!.replace(/\.xsh$/i, "");
  return {
    id: "",
    name: name || host,
    group: fields.get("group") || parts.at(-1) || "Xshell",
    host,
    port,
    protocol: "ssh",
    username: fields.get("username") || fields.get("user") || "",
    authType: "password",
    defaultMode: protocol === "SFTP" ? "sftp" : "shell",
  };
}
