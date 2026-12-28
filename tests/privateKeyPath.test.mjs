import assert from "node:assert/strict";
import test from "node:test";
import { normalizePrivateKeyPath } from "../src/privateKeyPath.ts";

test("normalizes Windows user .ssh paths to ~/.ssh/", () => {
  assert.equal(
    normalizePrivateKeyPath("C:\\Users\\shuyu\\.ssh\\id_ed25519"),
    "~/.ssh/id_ed25519",
  );
  assert.equal(
    normalizePrivateKeyPath("C:/Users/alice/.ssh/work/id_rsa"),
    "~/.ssh/work/id_rsa",
  );
  assert.equal(
    normalizePrivateKeyPath("  d:\\users\\bob\\.ssh\\my_key  "),
    "~/.ssh/my_key",
  );
});

test("normalizes macOS and Linux user .ssh paths to ~/.ssh/", () => {
  assert.equal(
    normalizePrivateKeyPath("/Users/alice/.ssh/id_ed25519"),
    "~/.ssh/id_ed25519",
  );
  assert.equal(
    normalizePrivateKeyPath("/home/bob/.ssh/sub/id_rsa"),
    "~/.ssh/sub/id_rsa",
  );
});

test("leaves non-.ssh and already portable paths unchanged", () => {
  assert.equal(normalizePrivateKeyPath("~/.ssh/id_ed25519"), "~/.ssh/id_ed25519");
  assert.equal(
    normalizePrivateKeyPath("%USERPROFILE%\\.ssh\\id_ed25519"),
    "%USERPROFILE%\\.ssh\\id_ed25519",
  );
  assert.equal(normalizePrivateKeyPath("D:\\keys\\server.pem"), "D:\\keys\\server.pem");
});
