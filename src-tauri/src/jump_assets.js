(async (key, origin, id, org, tree) => {
  if (location.origin !== origin) return;
  try {
    const current = org || decodeURIComponent(document.cookie.match(/(?:^|; )X-JMS-(?:LUNA-)?ORG=([^;]+)/)?.[1] || "");
    const get = async (suffix, path="assets/") => {
      const response = await fetch("/api/v1/perms/users/self/" + path + suffix, {
        headers: current ? {"X-JMS-ORG": current} : {}, redirect: "error"
      });
      if (!response.ok) throw Error();
      return response.json();
    };
    if (tree != null) {
      const page = await get("?" + tree, "nodes/children-with-assets/tree/");
      const results = (page.results || page).map(({id, key, pId, name, title, isParent, meta}) =>
        ({id,key,pId,name,title,isParent,meta:{type:meta?.type,data:{id:meta?.data?.id}}}));
      window[key] = {results,node_pagination:page.node_pagination,asset_pagination:page.asset_pagination};
      return;
    }
    const protocols = a => (a.permed_protocols || a.protocols || []).map(p => p.name || p);
    if (id) {
      const a = await get(id + "/");
      window[key] = { protocols: protocols(a), accounts: (a.permed_accounts || []).map(
        ({id, username, alias, name}) => ({id, username, alias, name})
      ) };
      return;
    }
    const assets = [];
    for (;;) {
      const data = await get("?limit=100&offset=" + assets.length);
      const rows = data.results || data;
      for (const a of rows) {
        assets.push({id:a.id, name:a.name, address:a.address, org:a.org_id || current,
          windows: protocols(a).includes("rdp") || /windows/i.test(JSON.stringify([a.platform,a.type,a.platform_type]))});
      }
      if (!rows.length || !data.next || assets.length >= data.count) break;
    }
    window[key] = {assets};
  } catch {
    window[key] = {error: true};
  }
})
