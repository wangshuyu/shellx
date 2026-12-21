import { parseXshell } from "../xshell";
import type { SessionConfig } from "../types";
import { promptForm } from "./Prompt";

export function XshellImport({
  sessions,
  onImport,
}: {
  sessions: SessionConfig[];
  onImport: (items: SessionConfig[]) => Promise<void>;
}) {
  async function load(files: File[]) {
    const items: SessionConfig[] = [];
    const key = (s: SessionConfig) => JSON.stringify([s.name, s.group, s.host, s.port, s.username]);
    const seen = new Set(sessions.map(key));
    const skipped: string[] = [];
    for (const f of files.filter((f) => /\.xsh$/i.test(f.name))) {
      try {
        if (f.size > 2 * 1024 * 1024) throw Error("文件过大");
        const s = parseXshell(f.webkitRelativePath || f.name, new Uint8Array(await f.arrayBuffer()));
        if (seen.has(key(s))) throw Error("重复");
        seen.add(key(s));
        items.push(s);
      } catch {
        skipped.push(f.name);
      }
    }
    const response = await promptForm(
      "导入 Xshell · " + items.length + " 个会话",
      <>
        <small>只导入 .xsh 连接信息，不读取密码或私钥。导入后请编辑会话补充认证信息。</small>
        {skipped.length > 0 && (
          <details>
            <summary>重复或不支持 · {skipped.length}</summary>
            {skipped.join("\n")}
          </details>
        )}
        {items.map((s, i) => (
          <label key={i}>
            <input name={String(i)} type="checkbox" defaultChecked />
            {s.group} / {s.name}　{s.username}@{s.host}:{s.port}
          </label>
        ))}
      </>,
      items.length ? ["导入"] : [],
    );
    const selected = items.filter((_, i) => response?.has(String(i)));
    if (selected.length) await onImport(selected);
  }
  return (
    <div className="sx-tools">
      {[false, true].map((folder) => (
        <label className="btn btn-sm" key={String(folder)}>
          {folder ? "导入目录" : "导入 Xshell"}
          <input
            type="file"
            hidden
            multiple
            accept=".xsh"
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
