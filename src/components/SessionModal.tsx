import { DEFAULT_GROUP, folderLabel } from "../sessionFolders";
import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import type { SessionConfig } from "../types";

interface Props {
  initial?: SessionConfig | null;
  defaultGroup?: string;
  existingGroups: string[];
  onClose: () => void;
  onSave: (session: SessionConfig, connectNow: boolean) => Promise<void>;
}

export function SessionModal({ initial, defaultGroup, existingGroups, onClose, onSave }: Props) {
  const [name, setName] = useState(initial?.name ?? "");
  const [group, setGroup] = useState(initial?.group.trim() || defaultGroup?.trim() || DEFAULT_GROUP);
  const [protocol, setProtocol] = useState<"ssh" | "ftp">(initial?.protocol ?? "ssh");
  const [defaultMode, setDefaultMode] = useState<"shell" | "sftp">(initial?.defaultMode ?? "shell");
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState(String(initial?.port ?? (initial?.protocol === "ftp" ? 21 : 22)));
  const [username, setUsername] = useState(initial?.username ?? "root");
  const [authType, setAuthType] = useState<"password" | "key">(initial?.authType ?? "password");
  const [password, setPassword] = useState(initial?.password ?? "");
  const [privateKeyPath, setPrivateKeyPath] = useState(initial?.privateKeyPath ?? "");
  const [passphrase, setPassphrase] = useState(initial?.passphrase ?? "");
  const [startDirectory, setStartDirectory] = useState(initial?.startDirectory ?? "");
  const [startDirectoryLocal, setStartDirectoryLocal] = useState(initial?.startDirectoryLocal ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const pickKeyFile = async () => {
    const selected = await open({
      multiple: false,
      title: "选择 SSH 私钥文件",
    });
    if (typeof selected === "string") {
      setPrivateKeyPath(selected);
    }
  };

  const pickLocalDir = async () => {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "选择本地初始目录",
    });
    if (typeof selected === "string") {
      setStartDirectoryLocal(selected);
    }
  };

  const handleSubmit = async (connectNow: boolean) => {
    if (!host.trim()) {
      setError("请填写主机地址");
      return;
    }
    if (!username.trim()) {
      setError("请填写用户名");
      return;
    }
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("端口需在 1 ~ 65535 之间");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const payload: SessionConfig = {
        id: initial?.id ?? "",
        name: name.trim() || `${username.trim()}@${host.trim()}`,
        group: group.trim() || DEFAULT_GROUP,
        protocol,
        defaultMode: protocol === "ftp" ? "sftp" : defaultMode,
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        authType: protocol === "ftp" ? "password" : authType,
        password: protocol === "ftp" || authType === "password" ? password : undefined,
        privateKeyPath: protocol === "ssh" && authType === "key" ? privateKeyPath.trim() : undefined,
        passphrase: protocol === "ssh" && authType === "key" && passphrase ? passphrase : undefined,
        startDirectory: startDirectory.trim() || undefined,
        startDirectoryLocal: startDirectoryLocal.trim() || undefined,
      };
      await onSave(payload, connectNow);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-header">
          <span>{initial?.id ? "会话属性" : "新对话（SSH / FTP）"}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="sftp-error" style={{ borderRadius: 5 }}>{error}</div>}

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>会话名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如：生产 Web-01"
                autoFocus
              />
            </div>
            <div className="form-field" style={{ minWidth: 0 }}>
              <label htmlFor="session-group">文件夹</label>
              <select
                id="session-group"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
              >
                {existingGroups.map((g) => (
                  <option key={g} value={g}>{folderLabel(g)}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>协议</label>
              <select
                value={protocol}
                onChange={(e) => {
                  const next = e.target.value as "ssh" | "ftp";
                  setProtocol(next);
                  if (next === "ftp" && port === "22") setPort("21");
                  if (next === "ssh" && port === "21") setPort("22");
                  if (next === "ftp") setDefaultMode("sftp");
                }}
              >
                <option value="ssh">SSH / SFTP</option>
                <option value="ftp">FTP（传统）</option>
              </select>
            </div>
            <div className="form-field">
              <label>默认打开视图</label>
              <select
                value={protocol === "ftp" ? "sftp" : defaultMode}
                disabled={protocol === "ftp"}
                onChange={(e) => setDefaultMode(e.target.value as "shell" | "sftp")}
              >
                <option value="shell">Shell 终端</option>
                <option value="sftp">SFTP / FTP 文件</option>
              </select>
            </div>
          </div>

          <div className="form-row">
            <div className="form-field">
              <label>主机地址 (IP / 域名)</label>
              <input
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="192.168.1.10"
              />
            </div>
            <div className="form-field">
              <label>端口</label>
              <input value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" />
            </div>
          </div>

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>用户名</label>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="root"
              />
            </div>
            <div className="form-field">
              <label>认证方式</label>
              <select
                value={protocol === "ftp" ? "password" : authType}
                disabled={protocol === "ftp"}
                onChange={(e) => setAuthType(e.target.value as "password" | "key")}
              >
                <option value="password">密码认证</option>
                <option value="key">私钥文件</option>
              </select>
            </div>
          </div>

          {protocol === "ftp" || authType === "password" ? (
            <div className="form-field">
              <label>密码</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入登录密码"
              />
            </div>
          ) : (
            <>
              <div className="form-field">
                <label>私钥路径</label>
                <div className="key-picker">
                  <input
                    value={privateKeyPath}
                    onChange={(e) => setPrivateKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519 或 id_rsa"
                  />
                  <button className="btn" type="button" onClick={pickKeyFile}>
                    浏览
                  </button>
                </div>
              </div>
              <div className="form-field">
                <label>私钥口令（无则留空）</label>
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="可选"
                />
              </div>
            </>
          )}

          <div className="form-field">
            <label>远程初始目录（可选）</label>
            <input
              value={startDirectory}
              onChange={(e) => setStartDirectory(e.target.value)}
              placeholder="/opt/app"
            />
          </div>

          <div className="form-field">
            <label>本地初始目录（可选）</label>
            <div className="key-picker">
              <input
                value={startDirectoryLocal}
                onChange={(e) => setStartDirectoryLocal(e.target.value)}
                placeholder="E:\Projects"
              />
              <button className="btn" type="button" onClick={pickLocalDir}>
                浏览
              </button>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button className="btn" onClick={() => handleSubmit(false)} disabled={saving}>
            保存
          </button>
          <button
            className="btn btn-primary"
            onClick={() => handleSubmit(true)}
            disabled={saving}
          >
            保存并连接
          </button>
        </div>
      </div>
    </div>
  );
}
