import { invoke } from "../diagnostics";
import { emit, listen } from "@tauri-apps/api/event";
import { promptForm } from "./Prompt";

type Challenge = { id: string; address: string; message: string; prompts: [string, boolean][] };

export async function installSshPrompts() {
  await listen<{ event: string; message: string; action: string }>("editor:retry", async ({ payload }) => {
    const answer = await promptForm("远程编辑", <pre>{payload.message}</pre>, [payload.action], AbortSignal.timeout(299000));
    await emit(payload.event, !!answer);
  });
  await listen<string>("editor:error", ({ payload }) => {
    void promptForm("远程编辑", payload, []);
  });
  await listen<string>("ssh:warning", ({ payload }) => {
    void promptForm("SSH 安全警告", payload, []);
  });
  await listen<Challenge>("ssh:challenge", async ({ payload: { id, address, message, prompts } }) => {
    const fields = prompts.length > 0;
    const data = await promptForm(
      (fields ? "交互认证 · " : "主机验证 · ") + address,
      <>
        <pre>{message}</pre>
        {prompts.map(([label, echo], i) => (
          <label key={i}>
            {label}
            <input
              autoFocus={i === 0}
              name={String(i)}
              type={echo ? "text" : "password"}
              autoComplete="off"
            />
          </label>
        ))}
      </>,
      fields ? ["提交"] : ["仅本次连接", "信任并保存"],
      AbortSignal.timeout(119000),
    );
    let answers: string[] | null = null;
    if (data && fields) answers = prompts.map((_, i) => String(data.get(String(i))));
    else if (data) answers = [data.get("action") === "信任并保存" ? "save" : "once"];
    await invoke("ssh_answer", { id, answers }).catch(() => {});
  });
}
