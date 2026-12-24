import test from "node:test";
import assert from "node:assert/strict";
import { errorSummary, invoke } from "../src/diagnostics.ts";

test("errors retain stage and location without the raw message or directory", () => {
  const e = new TypeError("打开本地文件失败: /private/token.txt (os error 5)");
  e.stack = e.message + "\n    at handler (http://localhost/private/App.tsx:12:45)";
  assert.equal(errorSummary(e), "打开本地文件失败 unknown TypeError os=5 at=App.tsx:12:45");
  assert.equal(errorSummary("读取远程目录超时 (/secret): timeout"), "读取远程目录超时 timeout");
});

test("IPC diagnostics preserve failures without recording credentials or terminal data", async t => {
  const events = [];
  const failure = "SSH 认证失败 secret";
  globalThis.window = { __TAURI_INTERNALS__: { async invoke(command, args) {
    if (command === "diagnostic_event") {
      events.push(args);
      throw Error("disk unavailable");
    }
    if (command === "ssh_connect") throw failure;
    return "secret";
  } } };
  t.after(() => { delete globalThis.window; });
  const tabId = "tab-123-abcde";
  await assert.rejects(invoke("ssh_connect", { tabId, config: { password: "secret" } }), e => e === failure);
  assert.equal(await invoke("ssh_write", { tabId, data: "secret" }), "secret");
  await invoke("get_log_info");
  await invoke("sftp_list", { tabId, path: "/secret" }, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].failed, true);
  assert.match(events[1].message, /ssh_connect tab=abcde failed ms=\d+ reason=SSH 认证失败 auth/);
  assert.doesNotMatch(JSON.stringify(events), /secret/);
});
