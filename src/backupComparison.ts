import type { GitHubBackupCheck } from "./types";

export function compareBackup(
  check: GitHubBackupCheck,
  lastBackupAt: number | undefined,
  changes: { changedAt?: number } | null,
) {
  const { cloudAt } = check;
  const localAt = changes?.changedAt ?? check.localAt;
  const identical = check.identical && changes?.changedAt == null;
  const bothChanged = !identical && changes != null && cloudAt != null &&
    lastBackupAt != null && cloudAt > lastBackupAt;
  let label: string;
  if (cloudAt == null) label = "云端暂无备份";
  else if (identical) label = "本地与云端一致";
  else if (localAt == null && check.localEmpty && !changes) label = "云端较新";
  else if (changes && cloudAt === lastBackupAt) label = "本地较新";
  else if (localAt == null || localAt === cloudAt) label = "内容不同，无法判断新旧";
  else label = localAt > cloudAt ? "本地较新" : "云端较新";
  return { label, localAt, bothChanged, differs: !identical && cloudAt != null };
}
