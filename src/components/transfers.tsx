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
      <div role="radiogroup" aria-label="同名文件处理方式">
        {[
          ["skip", "跳过"],
          ["overwrite", "覆盖"],
          ["newer", "仅覆盖较旧文件"],
          ["rename", "自动重命名"],
          ["resume", "核对已有内容后续传"],
        ].map(([value, label]) => {
          if (value === "resume" && !resumable) return null;
          return (
            <label key={value}>
              <input type="radio" name="choice" value={value} defaultChecked={value === "skip"} />
              {label}
            </label>
          );
        })}
      </div>
      <label>
        <input name="all" type="checkbox" />
        本次传输的其余同类冲突也这样处理
      </label>
    </>,
    ["继续"],
  );
  if (!data) throw Error("已取消传输");
  return { choice: String(data.get("choice")), all: data.has("all") };
}

export async function planTransfer(entries: FileEntry[], o: Options) {
  const jobs = await buildJobs(entries, o, conflict);
  if (!o.sync) return jobs;
  if (!jobs.length) {
    await promptForm("差异同步", "此方向没有需要传输的文件。", []);
    return [];
  }
  const data = await promptForm(
    "同步预览 · " + jobs.length + " 项",
    <>
      <div>仅传输勾选项，目标端多余的文件会保留。</div>
      {jobs.map((job, i) => (
        <label key={i}>
          <input type="checkbox" name={String(i)} defaultChecked />
          {job.existing ? "覆盖" : "新增"}　{job.dst}
        </label>
      ))}
    </>,
    ["开始同步"],
  );
  return jobs.filter((_, i) => data?.has(String(i)));
}
