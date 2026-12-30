import test from "node:test";
import assert from "node:assert/strict";
import { guardClose, trackTransfer, transferring, whenTransfersFinish } from "../src/activeTransfers.ts";

const choose = action => async () => new Map([["action", action]]);
const noop = async () => {};

test("cancel and background keep active tabs, stop waits for cancellation", async () => {
  let stop = 0;
  const finish = trackTransfer("a", async () => { stop++; finish(false); }, noop);
  assert.equal(await guardClose(["b"], noop), "close");
  assert.equal(await guardClose(["a"], async () => null), "cancel");
  assert.equal(await guardClose(["b", "a"], choose("后台继续")), "background");
  assert.equal(transferring("a"), true);
  assert.equal(stop, 0);
  assert.equal(await guardClose(["a"], choose("停止并关闭")), "close");
  assert.equal(stop, 1);
  assert.equal(transferring("a"), false);
});

test("restart waits for every batch, rejects new work and aborts on failure", async () => {
  for (const ok of [true, false]) {
    let ran = false;
    const a = trackTransfer("a", noop, async () => a(true));
    const b = trackTransfer("b", noop, async () => b(ok));
    const pending = whenTransfersFinish("更新", choose("等待完成"), async () => { ran = true; });
    assert.equal(trackTransfer("blocked", noop, noop), null);
    if (ok) await pending;
    else await assert.rejects(pending, /已取消更新/);
    assert.equal(ran, ok);
  }
});

test("explicit exit stops the batch before quitting", async () => {
  const finish = trackTransfer("quit", async () => finish(false), noop);
  let exited = false;
  await whenTransfersFinish("退出", choose("停止传输并退出"), async () => {
    assert.equal(transferring("quit"), false);
    exited = true;
  });
  assert.equal(exited, true);
});

test("failed cancellation keeps a live tab and still stops other batches", async () => {
  const finish = trackTransfer("offline", async () => { throw Error("offline"); }, noop);
  const other = trackTransfer("other", async () => other(false), noop);
  try {
    assert.equal(await guardClose(["offline", "other"], choose("停止并关闭")), "cancel");
    assert.equal(transferring("other"), false);
    await assert.rejects(whenTransfersFinish("退出", choose("停止传输并退出"), noop), /已取消退出/);
  } finally { finish(false); }
  const done = trackTransfer("ended", async () => { done(false); throw Error("late"); }, noop);
  assert.equal(await guardClose(["ended"], choose("停止并关闭")), "close");
});
