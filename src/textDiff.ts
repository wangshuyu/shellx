import { diffArrays, diffChars } from "diff";

interface Line {
  number: number;
  body: string;
  ending: string;
}

export interface DiffRow {
  left?: Line;
  right?: Line;
  changed: boolean;
  parts?: ReturnType<typeof inlineChanges>;
}

function lines(text: string): Line[] {
  if (!text) return [];
  const raw = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  if (raw.length > 12000) throw Error("单个文件超过 12,000 行，无法在窗口中显示");
  return raw.map((value, i) => {
    const body = value.replace(/\r?\n$|\r$/, "");
    return { number: i + 1, body, ending: value.slice(body.length) };
  });
}

function inlineChanges(a: string, b: string) {
  if (a.length + b.length > 6000) return;
  return diffChars(a, b, { maxEditLength: 128, timeout: 10 });
}

export function buildTextDiff(a: string, b: string) {
  const left = lines(a);
  const right = lines(b);
  const changes = diffArrays(left, right, {
    comparator: (x, y) => x.body === y.body, timeout: 350, maxEditLength: 3000,
  });
  if (!changes) throw Error("文件差异过多，无法在窗口中完成对比");
  const rows: DiffRow[] = [];
  const groups: number[] = [];
  let l = 0, r = 0;
  let inlineBudget = 200;
  function append(x?: Line, y?: Line) {
    const changed = x?.body !== y?.body || x?.ending !== y?.ending;
    if (changed && !rows.at(-1)?.changed) groups.push(rows.length);
    const start = performance.now();
    const parts = x && y && x.body !== y.body && inlineBudget > 0
      ? inlineChanges(x.body, y.body) : undefined;
    inlineBudget -= performance.now() - start;
    rows.push({ left: x, right: y, changed, parts });
  }
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    if (!change.added && !change.removed) {
      for (let j = 0; j < change.count; j++) append(left[l++], right[r++]);
      continue;
    }
    let removed = 0, added = 0;
    while (i < changes.length && (changes[i].added || changes[i].removed)) {
      if (changes[i].added) added += changes[i].count;
      else removed += changes[i].count;
      i++;
    }
    i--;
    for (let j = 0; j < Math.max(removed, added); j++) {
      append(j < removed ? left[l++] : undefined, j < added ? right[r++] : undefined);
    }
  }
  return { rows, groups };
}
