import assert from "node:assert/strict";
import test from "node:test";
import { compareBackup } from "../src/backupComparison.ts";

const check = { gistId: "abc", cloudAt: 200, localAt: 100, localEmpty: false, identical: false };

test("compare a newer cloud backup with the last restored or uploaded version", () => {
  assert.equal(compareBackup(check, 100, null).label, "云端较新");
  assert.equal(compareBackup({ ...check, localAt: 300 }, 300, null).label, "本地较新");
  assert.equal(compareBackup({ ...check, localAt: null, localEmpty: true }, undefined, null).label, "云端较新");
});

test("identical content wins over timestamps until another local edit", () => {
  const same = { ...check, identical: true };
  assert.equal(compareBackup(same, 100, {}).differs, false);
  assert.equal(compareBackup(same, 200, { changedAt: 300 }).label, "本地较新");
});

test("show which side is newer and flag changes on both devices", () => {
  for (const [localAt, label] of [[150, "云端较新"], [250, "本地较新"]]) {
    const result = compareBackup({ ...check, localAt }, 100, {});
    assert.equal(result.label, label);
    assert.equal(result.bothChanged, true);
  }
  const local = compareBackup({ ...check, localAt: null }, 200, {});
  assert.equal(local.label, "本地较新");
  assert.equal(local.bothChanged, false);
});

test("do not guess when timestamps are tied or missing", () => {
  for (const localAt of [200, null]) {
    assert.equal(compareBackup({ ...check, localAt }, undefined, null).label, "内容不同，无法判断新旧");
  }
  const absent = compareBackup({ ...check, cloudAt: null, gistId: null }, 100, {});
  assert.equal(absent.label, "云端暂无备份");
  assert.equal(absent.differs, false);
});
