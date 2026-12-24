import assert from "node:assert/strict";
import test from "node:test";
import { alignFileRows } from "../src/fileRows.ts";

const file = (name, size = 1) => ({ name, path: name, size, modified: 1, isDir: false });
const dir = name => ({ ...file(name), isDir: true });
const byName = { key: "name", dir: "asc" };

test("comparison leaves gaps on either side and keeps shared directories and files aligned", () => {
  const rows = alignFileRows(
    [file("SKILL.md"), dir("scripts"), file("notes")],
    [dir("node_modules"), file("SKILL.md"), dir("scripts")],
    byName, "local",
  );
  assert.deepEqual(rows.map(row => [row.left?.name, row.right?.name]), [
    [undefined, "node_modules"],
    ["scripts", "scripts"],
    ["notes", undefined],
    ["SKILL.md", "SKILL.md"],
  ]);
});

test("exact names align even for type conflicts, without merging case variants", () => {
  const rows = alignFileRows([dir("src"), file("README")], [file("src"), file("readme")], byName, "local");
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter(row => row.left && row.right).map(row => row.name), ["src"]);
});

test("size sorting follows the chosen side and falls back to the other side for missing entries", () => {
  const left = [file("a", 10), file("b", 1)];
  const right = [file("a", 2), file("b", 12), file("c", 5)];
  const names = side => alignFileRows(left, right, { key: "size", dir: "desc" }, side).map(row => row.name);
  assert.deepEqual(names("local"), ["a", "c", "b"]);
  assert.deepEqual(names("remote"), ["b", "c", "a"]);
});
