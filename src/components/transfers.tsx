import { useState } from "react";
import { diagnostic } from "../diagnostics";
import type { FileEntry } from "../types";
import { buildJobs, type Options } from "../transferJobs";
import { promptForm } from "./Prompt";

async function conflict(src: FileEntry, dst: FileEntry, resumable: boolean) {
  const describe = (f: FileEntry) =>
    f.size + " 字节 · " + (f.modified ? new Date(f.modified * 1000).toLocaleString() : "时间未知");
  const data = await promptForm(
    "目标已存在",
    <>
      <b>{dst.path}</b>
      <div>
        源文件　{describe(src)}
        <br />
        目标　　{describe(dst)}
      </div>
      <div className="transfer-conflict-actions">
        <label htmlFor="conflict-choice">操作</label>
        <select id="conflict-choice" name="choice" defaultValue="overwrite">
          <option value="overwrite">覆盖</option>
          <option value="skip">跳过</option>
          <option value="rename">重命名</option>
          <option value="newer">仅覆盖较旧文件</option>
          {resumable && <option value="resume">核对已有内容后续传</option>}
        </select>
        <label title="本次传输的其余同类冲突也这样处理">
          <input name="all" type="checkbox" />
          全部应用
        </label>
      </div>
    </>,
  );
  if (!data) throw Error("已取消传输");
  return { choice: String(data.get("choice")), all: data.has("all") };
}


function FileSelection({ jobs, base, excluded }: {
  jobs: Awaited<ReturnType<typeof buildJobs>>;
  base: string;
  excluded: Set<number>;
}) {
  const [top, setTop] = useState(0);
  const [unchecked, setUnchecked] = useState(0);
  const height = 28;
  const start = Math.max(0, Math.floor(top / height) - 4);
  const offset = base.replace(/[\\/]+$/, "").length + 1;
  return (
    <div className="diff-picker">
      <div className="diff-files" onScroll={e => setTop(e.currentTarget.scrollTop)}>
        <div style={{ height: jobs.length * height, paddingTop: start * height, boxSizing: "border-box" }}>
          {jobs.slice(start, start + 26).map((job, row) => {
            const i = start + row;
            const path = job.dst.slice(offset);
            return (
              <label key={job.id} title={path} style={{ height }}>
                <input type="checkbox" checked={!excluded.has(i)} onChange={e => {
                  if (e.target.checked) excluded.delete(i);
                  else excluded.add(i);
                  setUnchecked(excluded.size);
                }} />
                <span>{path}</span>
              </label>
            );
          })}
        </div>
      </div>
      <label>
        <input type="checkbox" checked={!unchecked}
          ref={el => { if (el) el.indeterminate = unchecked > 0 && unchecked < jobs.length; }}
          onChange={e => {
            excluded.clear();
            if (!e.target.checked) jobs.forEach((_, i) => excluded.add(i));
            setUnchecked(excluded.size);
          }} />
        全选
      </label>
    </div>
  );
}

export async function planTransfer(entries: FileEntry[], o: Options, direction: string) {
  if (!o.sync) return buildJobs(entries, o, conflict);
  const started = performance.now();
  let lists = 0, hashes = 0, reused = 0;
  const jobs = await buildJobs(entries, {
    ...o,
    list: (...args) => { lists++; return o.list(...args); },
    onCompare: cached => { if (cached) reused++; else hashes++; },
  }, conflict);
  diagnostic("TRANSFER", `preview lists=${lists} hashPairs=${hashes} reused=${reused} files=${jobs.length} ms=${Math.round(performance.now() - started)}`);
  await o.check();
  const title = "传输方向：" + direction;
  if (!jobs.length) {
    await promptForm(title, "没有需要传输的文件。", []);
    return [];
  }
  const excluded = new Set<number>();
  const data = await promptForm(title,
    <FileSelection jobs={jobs} base={o.base} excluded={excluded} />,
    ["开始传输"],
  );
  return data ? jobs.filter((_, i) => !excluded.has(i)) : [];
}
