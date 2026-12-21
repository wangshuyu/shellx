import { useState } from "react";
import { api } from "../api";
import { parseXshell } from "../xshell";
import type { SessionConfig } from "../types";
import { promptForm } from "./Prompt";

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function XshellSelectionList({ items }: { items: SessionConfig[] }) {
  const [checked, setChecked] = useState<boolean[]>(() => items.map(() => true));
  const allChecked = checked.every(Boolean);
  const toggleAll = () => setChecked(items.map(() => !allChecked));

  return (
    <>
      {items.length > 1 && (
        <label style={{ fontWeight: 600 }}>
          <input type="checkbox" checked={allChecked} onChange={toggleAll} />
          {allChecked ? "取消全选" : "全选"}（已选 {checked.filter(Boolean).length}/{items.length}）
        </label>
      )}
      {items.map((s, i) => (
        <label key={i}>
          <input
            name={String(i)}
            type="checkbox"
            checked={checked[i]}
            onChange={(e) => {
              const next = [...checked];
              next[i] = e.target.checked;
              setChecked(next);
            }}
          />
          [{s.protocol === "ftp" ? "FTP" : s.defaultMode === "sftp" ? "SFTP" : "SSH"}] {s.group} / {s.name}　
          {s.username ? `${s.username}@` : ""}
          {s.host}:{s.port}
        </label>
      ))}
    </>
  );
}

export function XshellImport({
  sessions,
  onImport,
}: {
  sessions: SessionConfig[];
  onImport: (items: SessionConfig[]) => Promise<void>;
}) {
  const [scanning, setScanning] = useState(false);

  async function importEntries(entries: { path: string; bytes: Uint8Array }[], sourceHint?: string) {
    const items: SessionConfig[] = [];
    const key = (s: SessionConfig) =>
      JSON.stringify([s.name, s.group, s.protocol, s.defaultMode, s.host, s.port, s.username]);
    const seen = new Set(sessions.map(key));
    const skipped: string[] = [];
    for (const entry of entries) {
      try {
        const s = parseXshell(entry.path, entry.bytes);
        if (seen.has(key(s))) throw Error("重复");
        seen.add(key(s));
        items.push(s);
      } catch {
        skipped.push(entry.path);
      }
    }
    const response = await promptForm(
      "导入 Xshell / Xftp · " + items.length + " 个会话",
      <>
        <small>只导入 .xsh / .xfp 连接信息，不读取密码或私钥。导入后请编辑会话补充认证信息。</small>
        {sourceHint && <small>{sourceHint}</small>}
        {skipped.length > 0 && (
          <details>
            <summary>重复或不支持 · {skipped.length}</summary>
            {skipped.join("\n")}
          </details>
        )}
        {items.length > 0 && <XshellSelectionList items={items} />}
      </>,
      items.length ? ["导入"] : [],
    );
    const selected = items.filter((_, i) => response?.has(String(i)));
    if (selected.length) await onImport(selected);
  }

  async function load(files: File[]) {
    const entries: { path: string; bytes: Uint8Array }[] = [];
    for (const f of files.filter((f) => /\.(xsh|xfp)$/i.test(f.name))) {
      if (f.size > 2 * 1024 * 1024) continue;
      entries.push({ path: f.webkitRelativePath || f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    }
    await importEntries(entries);
  }

  async function autoScan() {
    setScanning(true);
    try {
      const result = await api.scanXshellFiles();
      if (result.files.length === 0) {
        await promptForm(
          "未检测到 Xshell / Xftp 会话",
          <small>
            未在默认目录（文档\NetSarang Computer\...\Xshell 或 Xftp\Sessions）找到 .xsh / .xfp
            文件。如修改过会话目录，请点击「选择目录」手动导入。
          </small>,
          [],
        );
        return;
      }
      const entries = result.files.map((f) => ({
        path: f.relativePath,
        bytes: base64ToBytes(f.dataBase64),
      }));
      const hint = result.roots.length ? `已扫描：${result.roots.join("；")}` : undefined;
      await importEntries(entries, hint);
    } catch (e) {
      await promptForm("检索失败", String(e), []);
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="sx-tools">
      <button type="button" className="btn btn-sm" disabled={scanning} onClick={() => void autoScan()}>
        {scanning ? "检索中…" : "自动检索 Xshell / Xftp"}
      </button>
      {[false, true].map((folder) => (
        <label className="btn btn-sm" key={String(folder)}>
          {folder ? "选择目录" : "选择文件"}
          <input
            type="file"
            hidden
            multiple
            accept=".xsh,.xfp"
            {...(folder ? { webkitdirectory: "" } : {})}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length) void load(files).catch((e) => promptForm("导入失败", String(e), []));
            }}
          />
        </label>
      ))}
    </div>
  );
}
