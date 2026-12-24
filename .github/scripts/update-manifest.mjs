import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const { version, plugins } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const publicKey = Buffer.from(plugins.updater.pubkey, "base64").toString().split("\n")[1];
const keyId = Buffer.from(publicKey, "base64").subarray(2, 10);
function entry(suffix) {
  const filename = `ShellX_${version}_x64${suffix}`;
  const path = join(dir, filename);
  if (!statSync(path).size) throw new Error(`Empty installer: ${filename}`);
  const signature = readFileSync(path + ".sig", "utf8").trim();
  const encoded = Buffer.from(signature, "base64").toString().split("\n")[1];
  if (!Buffer.from(encoded, "base64").subarray(2, 10).equals(keyId)) {
    throw new Error(`Signing key does not match ShellX public key: ${filename}`);
  }
  return { signature, url: `https://github.com/wangshuyu/shellx/releases/download/v${version}/${filename}` };
}
const nsis = entry("-setup.exe");
const platforms = {
  "windows-x86_64-nsis": nsis,
  "windows-x86_64-msi": entry("_en-US.msi"),
  "windows-x86_64": nsis,
};
writeFileSync(join(dir, "latest.json"), JSON.stringify({ version, platforms }, null, 2));
