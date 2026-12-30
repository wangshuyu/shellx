export type Asset = { id: string; name: string; address: string; windows: boolean; org: string };
export type Branch = { key: string; name: string; children: Branch[]; assets: Asset[]; count: number };
type Row = {
  id: string; key?: string; pId?: string; name?: string; title?: string; isParent?: boolean;
  meta?: {type?: string; data?: {id?: string}};
};
export type TreePage = {
  results: Row[];
  node_pagination?: {has_more: boolean; next?: string};
  asset_pagination?: {has_more: boolean; next_offset?: number};
};

export async function loadAuthorizationTree(assets: Asset[], request: (query:string)=>Promise<TreePage>, concurrency = 3) {
  const index = new Map(assets.map(a=>[a.id,a]));
  const folders = new Map<string,Branch>();
  const root: Branch = {key:"",name:"",children:[],assets:[],count:0};
  folders.set("",root);
  const mounted = new Set<string>();
  const members = new Map<Branch, Set<string>>();
  function attach(branch: Branch, asset: Asset) {
    let ids = members.get(branch);
    if (!ids) members.set(branch, ids = new Set());
    if (!ids.has(asset.id)) {
      ids.add(asset.id);
      branch.assets.push(asset);
    }
  }
  async function fetchRows(parent: Branch) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    let cursor = "", offset: number | undefined;
    for (;;) {
      const params = new URLSearchParams();
      if (parent.key) params.set("parent_key",parent.key);
      if (offset === undefined) {
        params.set("node_page_size","100");
        if (cursor) params.set("node_cursor",cursor);
        if (parent.key && !cursor) params.set("leaf_asset_page_size","100");
      } else {
        params.set("include_nodes","false");
        params.set("include_assets","true");
        params.set("asset_page_size","100");
        params.set("asset_offset",String(offset));
      }
      const query=params.toString();
      if (seen.has(query)) throw Error("重复的目录分页");
      seen.add(query);
      const page=await request(query);
      rows.push(...page.results);
      const nodes=page.node_pagination, items=page.asset_pagination;
      if (offset === undefined && nodes?.has_more && nodes.next) {
        cursor=new URL(nodes.next,"https://localhost").searchParams.get("node_cursor") || "";
      } else if (items?.has_more && items.next_offset != null) {
        offset=items.next_offset;
      } else if (parent.key && offset === undefined && nodes && !items) {
        offset=0;
      } else break;
    }
    return rows;
  }
  const queue = [root];
  function append(parent: Branch, rows: Row[]) {
    const childRows = rows.filter(r=>r.isParent || r.meta?.type==="node");
    for (const r of childRows) {
      const key=String(r.key || r.id);
      if (folders.has(key)) continue;
      const name=(r.name || r.title || key).replace(/\s*\(\d+\)\s*$/, "");
      const folder:Branch={name,key,children:[],assets:[],count:0};
      folders.set(key,folder);
      queue.push(folder);
      (folders.get(String(r.pId)) ?? parent).children.push(folder);
    }
    for (const r of rows) {
      if (r.isParent || r.meta?.type==="node") continue;
      const a=index.get(r.meta?.data?.id || "") || index.get(r.key || "") || index.get(r.id);
      if (!a) continue;
      const dest=folders.get(String(r.pId)) ?? parent;
      attach(dest, a);
      mounted.add(a.id);
    }
  }
  // Concurrent requests, stable insertion order even if a sibling responds first.
  const limit = Math.min(3, Math.max(1, Math.trunc(concurrency) || 1));
  for (let i = 0; i < queue.length;) {
    const batch = queue.slice(i, i + limit);
    const results = await Promise.all(batch.map(fetchRows));
    results.forEach((rows, j) => append(batch[j], rows));
    i += batch.length;
  }
  if (!mounted.size) throw Error("未匹配到授权目录");
  const rest=assets.filter(a=>!mounted.has(a.id));
  if (rest.length) root.children.push({key:"__rest",name:"其他授权资产",children:[],assets:rest,count:0});
  function count(branch:Branch) {
    const all=new Set(branch.assets);
    for (const child of branch.children) count(child).forEach(a=>all.add(a));
    branch.count=all.size;
    return all;
  }
  // Flatten only JumpServer's top-level DEFAULT container.
  root.children = root.children.flatMap(folder => {
    if (folder.name.trim().toUpperCase() !== "DEFAULT") return [folder];
    for (const asset of folder.assets) {
      attach(root, asset);
    }
    return folder.children;
  });
  count(root);
  return root;
}

const searchable = new WeakMap<Asset, [string, string]>();
function matches(asset: Asset, text: string) {
  let fields = searchable.get(asset);
  if (!fields) {
    fields = [asset.name?.toLowerCase() ?? "", asset.address?.toLowerCase() ?? ""];
    searchable.set(asset, fields);
  }
  return fields[0].includes(text) || fields[1].includes(text);
}

// Match descendants of a named folder even if that folder is collapsed.
export function searchJumpAssets(assets: Asset[], tree: Branch | undefined, query: string) {
  const text = query.trim().toLowerCase();
  if (!text) return assets;
  const matched = new Set<string>();
  function visit(branch: Branch, parentMatched: boolean) {
    const include = parentMatched || branch.name.toLowerCase().includes(text);
    if (include) branch.assets.forEach(a => matched.add(a.id));
    branch.children.forEach(child => visit(child, include));
  }
  if (tree) visit(tree, false);
  return assets.filter(a => matched.has(a.id) || matches(a, text));
}
