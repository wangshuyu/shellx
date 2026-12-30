import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";

export function promptForm(
  title: string,
  body: ReactNode,
  actions = ["确定"],
  signal?: AbortSignal,
): Promise<FormData | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const dialog = document.createElement("dialog");
    dialog.className = "sx-dialog";
    document.body.append(dialog);
    const root = createRoot(dialog);
    const abort = () => {
      if (dialog.open) dialog.close();
      else dialog.dispatchEvent(new Event("close"));
    };
    let result: FormData | null = null;
    dialog.onclose = () => {
      signal?.removeEventListener("abort", abort);
      root.unmount();
      dialog.remove();
      resolve(result);
    };
    flushSync(() =>
      root.render(
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            data.set("action", (e.nativeEvent as SubmitEvent).submitter?.textContent ?? actions[0]);
            result = data;
            dialog.close();
          }}
        >
          <strong>{title}</strong>
          <section>{body}</section>
          <footer>
            <button type="button" className="btn" onClick={abort}>
              取消
            </button>
            {actions.map((action, i) => (
              <button key={action} className={i === actions.length - 1 ? "btn btn-primary" : "btn"}>
                {action}
              </button>
            ))}
          </footer>
        </form>,
      ),
    );
    const show = () => {
      dialog.showModal();
      dialog.querySelector<HTMLElement>("input:not([type=checkbox],[type=radio]),textarea,select")?.focus();
    };
    if (document.documentElement.dataset.locked) {
      window.addEventListener("shellx:unlocked", show, { once: true, signal });
    } else show();
    signal?.addEventListener("abort", abort, { once: true });
  });
}
