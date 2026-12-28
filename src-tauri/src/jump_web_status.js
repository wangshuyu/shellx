// Web login may open the terminal inside a same-origin Luna frame.
(origin => {
  if (location.origin !== origin || !location.pathname.startsWith("/luna/")) return;
  let page;
  try { page = top.document; } catch { return; }
  const report = state => { page.title = "shellx-connector-" + state; };
  let current;
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      const url = new URL(socket.url);
      if (url.host !== location.host || url.protocol !== "wss:" ||
          !["/koko/ws/terminal/", "/koko/lion/ws/connect/"].includes(url.pathname)) return socket;
      current = socket;
      report("opening");
      socket.addEventListener("open", () => {
        if (current === socket) report("connected");
      });
      const closed = () => {
        if (current !== socket) return;
        current = undefined;
        report("disconnected");
      };
      socket.addEventListener("error", closed);
      socket.addEventListener("close", closed);
      return socket;
    }
  });
})
