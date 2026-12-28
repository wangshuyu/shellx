export function normalizePrivateKeyPath(raw: string): string {
  const trimmed = raw.trim();
  const winMatch = trimmed.match(/^[a-zA-Z]:[\\/]Users[\\/][^\\/]+[\\/]\.ssh[\\/](.+)$/i);
  if (winMatch) {
    return `~/.ssh/${winMatch[1].replace(/\\/g, "/")}`;
  }
  const unixMatch = trimmed.match(/^\/(?:Users|home)\/[^/]+\/\.ssh\/(.+)$/);
  if (unixMatch) {
    return `~/.ssh/${unixMatch[1]}`;
  }
  return trimmed;
}
