import assert from "node:assert/strict";
import test from "node:test";
import { buildTextDiff } from "../src/textDiff.ts";

test("insertions and deletions leave gaps without shifting the remaining lines", () => {
  const { rows, groups } = buildTextDiff("a\nremove\nb\nc\n", "a\nb\nadd\nc\n");
  assert.deepEqual(groups, [1, 3]);
  assert.deepEqual(rows.map(({ left, right }) => [left?.number, right?.number]),
    [[1, 1], [2, undefined], [3, 2], [undefined, 3], [4, 4]]);
});

test("adjacent edits form one block and highlight only the changed characters", () => {
  const { rows, groups } = buildTextDiff("名称 = 1\n旧\n", "名称 = 2\n新\n");
  assert.deepEqual(groups, [0]);
  assert.deepEqual(rows[0].parts.filter((p) => p.added || p.removed).map((p) => p.value), ["1", "2"]);
});

test("line endings and a missing final newline remain visible", () => {
  const { rows, groups } = buildTextDiff("one\r\ntwo\n", "one\ntwo");
  assert.deepEqual(groups, [0]);
  assert.deepEqual(rows.map((row) => [row.left.ending, row.right.ending]), [["\r\n", "\n"], ["\n", ""]]);
});

test("empty, blank and identical files have accurate line numbers", () => {
  assert.deepEqual(buildTextDiff("", ""), { rows: [], groups: [] });
  assert.deepEqual(buildTextDiff("", "\n").groups, [0]);
  assert.equal(buildTextDiff("x\n\n", "x\n\n").rows.length, 2);
  assert.deepEqual(buildTextDiff("x\n", "x\n").groups, []);
});
