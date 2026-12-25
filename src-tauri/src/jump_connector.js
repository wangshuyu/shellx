(({origin, id, ticket, protocol}) => {
  const rdp = protocol === "rdp";
  const path = rdp ? "/luna/lion/connect" : "/luna/koko/connect";
  if (top !== window || location.origin !== origin || location.pathname !== path ||
      new URLSearchParams(location.search).get("token") !== id) return;

  const report = state => { document.title = "shellx-connector-" + state; };
  const NativeSocket = window.WebSocket;
  const endpoint = rdp ? "/koko/lion/ws/connect/" : "/koko/ws/terminal/";
  let finished = false;
  const timeout = setTimeout(() => {
    if (!finished) report("timeout");
  }, 20000);

  // Lion sends file bytes in a separate HTTP request after opening the socket.
  if (rdp && window.XMLHttpRequest) {
    const uploadTicket = ticket;
    const proto = window.XMLHttpRequest.prototype;
    const open = proto.open;
    let notice;
    proto.open = function (...args) {
      if (String(args[0]).toUpperCase() !== "POST") return Reflect.apply(open, this, args);
      const url = new URL(args[1], location.href);
      if (finished || url.origin !== origin || url.username || url.password ||
          !/^\/koko\/lion\/api\/tunnels\/[^/]+\/streams\/\d+\/[^/]+$/.test(url.pathname) ||
          url.searchParams.get("token") !== id) return Reflect.apply(open, this, args);
      if (!url.searchParams.get("ticket")) {
        url.searchParams.set("ticket", uploadTicket);
        args[1] = url.href;
      }
      const result = Reflect.apply(open, this, args);
      this.addEventListener("load", () => {
        const status = this.status;
        const login = this.responseURL && new URL(this.responseURL).pathname.includes("/auth/login");
        if (!login && status >= 200 && status < 300) return;
        const reason = login || status === 401 ? "请重新连接资产后再上传" :
          status === 403 ? "请检查会话授权和文件上传权限" :
          status === 413 ? "文件超过服务器大小限制" :
          status === 404 ? "请检查传输通道是否仍有效" : "请检查堡垒机传输服务";
        notice?.remove();
        const message = notice = document.createElement("div");
        message.style.cssText = "position:fixed;right:14px;top:14px;z-index:2147483647;background:#792929;color:white;padding:12px;border-radius:6px;cursor:pointer";
        message.textContent = "上传失败（" + (login ? "登录失效" : "HTTP " + status) + "）" + reason;
        message.onclick = () => message.remove();
        document.body.appendChild(message);
        setTimeout(() => message.remove(), 12000);
      }, {once:true});
      return result;
    };
  }

  // Attach the socket ticket only to the first matching connection.
  window.WebSocket = new Proxy(NativeSocket, {
    construct(target, args, newTarget) {
      const url = new URL(args[0], location.href);
      if (!ticket || url.protocol !== "wss:" || url.host !== location.host ||
          url.pathname !== endpoint || (url.searchParams.get("token") || url.searchParams.get("TOKEN_ID")) !== id) {
        return Reflect.construct(target, args, newTarget);
      }
      if (!url.searchParams.get("ticket")) url.searchParams.set("ticket", ticket);
      ticket = "";
      args[0] = url.href;
      const socket = Reflect.construct(target, args, newTarget);
      report("opening");
      let failed = false, rendered = false;
      let timer;
      socket.addEventListener("open", () => {
        clearTimeout(timeout);
        const check = () => {
          if (finished) return;
          const visible = rdp
            ? [...document.querySelectorAll("canvas")].some(c => c.width > 100 && c.height > 100 && c.getClientRects().length)
            : document.querySelector(".xterm-screen");
          if (visible) {
            rendered = true;
            report("connected");
            clearInterval(timer);
          }
        };
        timer = setInterval(check, 500);
        setTimeout(() => {
          clearInterval(timer);
          if (!finished && !rendered) report("empty");
        }, 20000);
      });
      const stop = () => {
        finished = true;
        clearInterval(timer);
        clearTimeout(timeout);
      };
      socket.addEventListener("error", () => { failed = true; stop(); report("socket-error"); });
      socket.addEventListener("close", () => { stop(); if (!failed) report("disconnected"); });
      return socket;
    }
  });
})
