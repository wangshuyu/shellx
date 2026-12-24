import { useState } from "react";
import { api } from "../api";
import type { FileEntry, DirListing } from "../types";
import { permissionBits, type Kind } from "../transferJobs";
import { promptForm } from "./Prompt";

type List = (kind: Kind, path: string, background: boolean) => Promise<DirListing>;
async function* walk(list: List, path: string, signal?: AbortSignal) {
  const pending = [path];
  const seen = new Set<string>();
  while (pending.length) {
    signal?.throwIfAborted();
    const dir = await list("remote", pending.pop()!, true);
    if (seen.has(dir.path)) continue;
    seen.add(dir.path);
    for (const entry of dir.entries) {
      signal?.throwIfAborted();
      yield entry;
      if (entry.isDir) pending.push(entry.path);
    }
  }
}

function Permissions({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  const mode = parseInt(value, 8) || 0;
  return (
    <>
      <input
        name="mode"
        value={value}
        required
        pattern="[0-7]{3}"
        maxLength={3}
        placeholder="八进制权限，如 755"
        onChange={(e) => setValue(e.target.value)}
      />
      {["所有者", "用户组", "其他用户"].map((label, i) => (
        <div className="sx-tools" key={label}>
          {label}
          {["读取", "写入", "执行"].map((action, j) => {
            const bit = 1 << (8 - i * 3 - j);
            return (
              <label key={action}>
                <input
                  type="checkbox"
                  checked={!!(mode & bit)}
                  onChange={() => setValue((mode ^ bit).toString(8).padStart(3, "0"))}
                />
                {action}
              </label>
            );
          })}
        </div>
      ))}
      <label>
        <input name="recursive" type="checkbox" />
        递归修改所有子目录及文件（统一使用上述权限）
      </label>
      <small className="permission-help">
        <span>三位数字从左到右分别对应所有者、用户组、其他用户。</span>
        <span>每位按权限相加，读 4、写 2、执行 1，无权限为 0。目录的执行权允许进入目录。</span>
        <span><b>600</b> 私密文件，仅所有者可读写。</span>
        <span><b>644</b> 普通文件，所有者可读写，其余人只读。</span>
        <span><b>700</b> 私有目录或脚本，仅所有者可读、写、执行。</span>
        <span><b>755</b> 共享目录或脚本，所有者可读、写、执行，其余人可读、执行。</span>
      </small>
    </>
  );
}
export async function changePermissions(tab: string, ftp: boolean, entries: FileEntry[], list: List) {
  const initial = ftp ? "" : permissionBits(entries[0].permissions).toString(8).padStart(3, "0");
  const data = await promptForm("远程权限 · " + entries.length + " 项", <Permissions initial={initial} />, [
    "应用",
  ]);
  if (!data) return;
  const paths = new Set<string>();
  for (const entry of entries) {
    paths.add(entry.path);
    if (data.has("recursive") && entry.isDir)
      for await (const child of walk(list, entry.path)) paths.add(child.path);
  }
  const mode = parseInt(String(data.get("mode")), 8);
  if (
    paths.size > 1 &&
    !(await promptForm("确认批量修改", paths.size + " 项将改为 " + data.get("mode"), ["修改"]))
  )
    return;
  for (const path of [...paths].reverse()) await api.remoteChmod(tab, path, mode, ftp);
}
