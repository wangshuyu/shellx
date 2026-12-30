type Prompt = (title: string, message: string, actions: string[]) => Promise<FormData | null>;

type Batch = {
  done: Promise<boolean>;
  cancel: () => Promise<void>;
  resume: () => Promise<void>;
};
const active = new Map<string, Batch>();
let finishing = false;

export function trackTransfer(id: string, cancel: Batch["cancel"], resume: Batch["resume"]) {
  if (finishing || active.has(id)) return null;
  let resolve!: (ok: boolean) => void;
  const done = new Promise<boolean>(complete => { resolve = complete; });
  const batch = { done, cancel, resume };
  active.set(id, batch);
  return (ok: boolean) => {
    if (active.get(id) === batch) active.delete(id);
    resolve(ok);
  };
}

export function transferring(id: string) {
  return active.has(id);
}

async function controlBatches(batches: Batch[], stop: boolean) {
  const results = await Promise.allSettled(batches.map(async batch => stop ? batch.cancel() : batch.resume()));
  const running = new Set(active.values());
  return results.some((result, i) => result.status === "rejected" && running.has(batches[i]));
}

export async function guardClose(ids: string[], promptForm: Prompt) {
  const busy = ids.flatMap(id => active.get(id) ?? []);
  if (!busy.length) return "close";
  const answer = await promptForm("文件正在传输",
    busy.length + " 个标签仍有传输任务。后台继续会保留这些标签，停止传输可能留下未完成的文件。",
    ["停止并关闭", "后台继续"]);
  if (!answer) return "cancel";
  if (answer.get("action") === "后台继续") return "background";
  if (await controlBatches(busy, true)) {
    await promptForm("无法停止传输", "部分任务仍在运行，已保留标签。请检查连接后重试。", []);
    return "cancel";
  }
  await Promise.all(busy.map(batch => batch.done));
  return ids.some(transferring) ? "cancel" : "close";
}

// Reserve the queue before waiting, so a newly started batch cannot race exit or restart.
export async function whenTransfersFinish(reason: "退出" | "更新", promptForm: Prompt, action: () => Promise<void>) {
  if (finishing) return;
  finishing = true;
  try {
    const batches = [...active.values()];
    if (batches.length) {
      const answer = await promptForm("仍有文件正在传输",
        batches.length + " 个标签正在传输。选择等待将恢复暂停的任务，全部成功后自动" + reason + "。",
        reason === "退出" ? ["停止传输并退出", "等待完成"] : ["等待完成"]);
      if (!answer) return;
      const stop = answer.get("action") === "停止传输并退出";
      if (await controlBatches(batches, stop)) throw Error("无法控制正在进行的传输，已取消" + reason);
      const results = await Promise.all(batches.map(batch => batch.done));
      if (!stop && results.includes(false)) throw Error("传输已停止或失败，已取消" + reason);
    }
    await action();
  } finally {
    finishing = false;
  }
}
