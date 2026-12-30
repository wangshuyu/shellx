import type { QuickCommand as Command } from "../types";
import { ChevronRight, Settings, TerminalSquare } from "lucide-react";
import type { Terminal, IDisposable } from "@xterm/xterm";
import { promptForm } from "./Prompt";
import { api } from "../api";

export async function pasteSafe(term: Terminal, text: string) {
  if (!text) return;
  if (
    /[\r\n\x1b]/.test(text) &&
    !(await promptForm("粘贴内容可能立即执行", <pre>{text}</pre>, ["确认粘贴"]))
  )
    return;
  term.paste(text);
  term.focus();
}

// Decorate parsed cells rather than modifying the server's control sequences.
export function highlightOutput(term: Terminal) {
  const colors: Record<string, string> = {
    ERROR: "#ff6464",
    FATAL: "#ff6464",
    EXCEPTION: "#ff6464",
    WARN: "#f1b347",
    WARNING: "#f1b347",
    SUCCESS: "#40cf95",
    INFO: "#5faaff",
  };
  const decorations: IDisposable[] = [];
  let frame = 0;
  let lastDraw = -Infinity;
  let timer: number | undefined;
  function draw() {
    frame = 0;
    lastDraw = performance.now();
    decorations.splice(0).forEach((d) => d.dispose());
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return;
    for (let y = buffer.viewportY; y < buffer.viewportY + term.rows; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      let x = 0, i = 0;
      for (const m of text.matchAll(/\b(ERROR|FATAL|EXCEPTION|WARN(?:ING)?|SUCCESS|INFO)\b/gi)) {
        while (i < m.index! && x < line.length) {
          const cell = line.getCell(x++);
          if (cell?.getWidth()) i += cell.getChars().length || 1;
        }
        while (x < line.length && line.getCell(x)?.getWidth() === 0) x++;
        const marker = term.registerMarker(y - buffer.baseY - buffer.cursorY);
        if (!marker) continue;
        decorations.push(marker);
        term.registerDecoration({
          marker,
          x,
          width: m[0].length,
          foregroundColor: colors[m[0].toUpperCase()],
        });
      }
    }
  }
  const schedule = () => {
    if (frame || timer !== undefined) return;
    const delay = 75 - (performance.now() - lastDraw);
    if (delay <= 0) frame = requestAnimationFrame(draw);
    else timer = window.setTimeout(() => { timer = undefined; frame = requestAnimationFrame(draw); }, delay);
  };
  const listeners = [term.onWriteParsed(schedule), term.onScroll(schedule), term.onResize(schedule)];
  schedule();
  return () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    [...listeners, ...decorations].forEach((d) => d.dispose());
  };
}

const commandKey = "shellx.commands";
export const readCommands = (): Command[] => JSON.parse(localStorage.getItem(commandKey) || "[]");

export function QuickCommandMenu({
  tabId, sessionId, term, onDismiss, x, y,
}: {
  tabId: string;
  sessionId: string;
  term: () => Terminal | null;
  onDismiss: () => void;
  x: number;
  y: number;
}) {
  const commands = readCommands();
  const available = commands.filter((c) => !c.scope || c.scope === sessionId);
  const groups = [
    { label: "常用命令", items: available.filter((c) => !c.scope) },
    { label: "当前会话命令", items: available.filter((c) => c.scope === sessionId) },
  ];
  const labelFor = (c: Command) => c.group ? c.group + " / " + c.name : c.name;

  async function manage() {
    onDismiss();
    let pos = -1;
    if (available.length) {
      const choice = await promptForm(
        "管理快捷命令",
        <select name="command" aria-label="选择要编辑的快捷命令">
          <option value="-1">＋ 添加快捷命令</option>
          {groups.map(({ label, items }) => items.length > 0 && (
            <optgroup key={label} label={label}>
              {items.map((c) => (
                <option key={commands.indexOf(c)} value={commands.indexOf(c)}>{labelFor(c)}</option>
              ))}
            </optgroup>
          ))}
        </select>,
        ["下一步"],
      );
      if (!choice) return;
      pos = Number(choice.get("command"));
    }
    const item = commands[pos];
    const data = await promptForm(
      item ? "编辑快捷命令" : "添加快捷命令",
      <>
        <input name="name" required placeholder="名称" defaultValue={item?.name} />
        <input name="group" placeholder="分组" defaultValue={item?.group} />
        <textarea
          name="text"
          rows={5}
          required
          placeholder="命令（本地明文保存，请勿填写密码）"
          defaultValue={item?.text}
        />
        <label>
          <input type="checkbox" name="private" defaultChecked={!!item?.scope} />
          仅当前会话
        </label>
      </>,
      item ? ["删除", "保存"] : ["保存"],
    );
    if (!data) return;
    const current = readCommands();

    if (data.get("action") === "删除") {
      if (pos < 0 || !(await promptForm("确认删除命令", item?.name, ["删除"]))) return;
      current.splice(pos, 1);
    } else {
      const command = {
        name: String(data.get("name")),
        group: String(data.get("group")),
        text: String(data.get("text")),
        scope: data.has("private") ? sessionId : "",
      };
      if (pos >= 0) current[pos] = command;
      else current.push(command);
    }
    localStorage.setItem(commandKey, JSON.stringify(current));
    window.dispatchEvent(new Event("shellx:commands-changed"));
  }

  async function choose(selected: Command) {
    onDismiss();
    const data = await promptForm("当前终端 · " + selected.name, <pre>{selected.text}</pre>, ["填入", "执行"]);
    const terminal = term();
    if (!data || !terminal) return;
    if (data.get("action") === "填入") return pasteSafe(terminal, selected.text);
    if (data.get("action") !== "执行") return;
    await api
      .sshWrite(tabId, selected.text.replace(/\r?\n/g, "\r") + "\r")
      .catch((e) => promptForm("执行失败", String(e), []));
    term()?.focus();
  }

  return (
    <div className="ctx-sub">
      <button type="button" className="ctx-item" aria-haspopup="true">
        <span className="ctx-item-label"><TerminalSquare size={13} />快捷命令</span>
        <ChevronRight size={13} />
      </button>
      <div
        className="ctx-submenu"
        style={{
          ...(x + 460 > window.innerWidth && x >= 280 ? { left: "auto", right: "100%" } : {}),
          maxHeight: window.innerHeight - y - 100,
        }}
      >
        {groups.map(({ label, items }) => items.length > 0 && (
          <div key={label}>
            <div className="quick-command-heading">{label}</div>
            {items.map((c) => (
              <button type="button" key={commands.indexOf(c)} className="ctx-item" onClick={() => choose(c)}>
                {labelFor(c)}
              </button>
            ))}
            <div className="ctx-sep" />
          </div>
        ))}
        <button type="button" className="ctx-item" onClick={manage}>
          <Settings size={13} />管理快捷命令
        </button>
      </div>
    </div>
  );
}
