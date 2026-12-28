import assert from "node:assert/strict";
import test from "node:test";
import { sidebarConnection } from "../src/sidebarConnection.ts";

test("a sidebar double-click connects once and a single click only focuses", () => {
  let calls = 0;
  const row = sidebarConnection("host", () => calls++);
  const target = {};
  row.onClick({ target, currentTarget: target, detail: 1 });
  assert.equal(calls, 0);
  row.onClick({ target, currentTarget: target, detail: 2 });
  row.onDoubleClick();
  assert.equal(calls, 1);
});

test("Enter connects once, ignoring key repeat and child controls", () => {
  let calls = 0;
  const row = sidebarConnection("host", () => calls++);
  const target = {};
  const event = { target, currentTarget: target, key: "Enter", preventDefault() {} };
  row.onKeyDown({ ...event, target: {} });
  row.onKeyDown({ ...event, repeat: true });
  assert.equal(calls, 0);
  row.onKeyDown(event);
  assert.equal(calls, 1);
  row.onClick({ ...event, detail: 0 });
  assert.equal(calls, 2);
});
