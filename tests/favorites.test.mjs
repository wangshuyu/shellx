import assert from "node:assert/strict";
import test from "node:test";
import { reorderFavorite, toggleFavorite } from "../src/sessionFolders.ts";

const a = "session:a", b = "asset:gateway:b", c = "session:c";
const keys = Object.freeze([a, b, c]);

test("new and re-added favorites go last", () => {
  assert.deepEqual(toggleFavorite([b, a], c), [b, a, c]);
  assert.deepEqual(toggleFavorite(toggleFavorite(keys, b), b), [a, c, b]);
});

test("move across session and asset rows in either direction", () => {
  assert.deepEqual(reorderFavorite(keys, b, a, false), [b, a, c]);
  assert.deepEqual(reorderFavorite(keys, a, c, true), [b, c, a]);
  assert.deepEqual(reorderFavorite(keys, a, c, false), [b, a, c]);
});

test("ignore self and missing targets", () => {
  assert.equal(reorderFavorite(keys, a, a, true), keys);
  assert.equal(reorderFavorite(keys, a, "missing", true), keys);
});
