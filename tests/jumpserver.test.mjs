import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

const origin = "https://jump.example:8443";
function load(name, context) {
  return runInNewContext(readFileSync(new URL("../src-tauri/src/jump_" + name + ".js", import.meta.url), "utf8"), context);
}

test("JumpServer fills only the intended login form and pauses for verification", () => {
  const window = {};
  const field = () => ({value:"", dispatchEvent() {}});
  const user = field(), secret = field();
  let clicks = 0, captcha = false;
  const button = {click() { clicks++; }, hasAttribute() { return false; }};
  const form = {method:"post", action: origin + "/core/auth/login/", querySelector(selector) {
    if (selector === "#id_username") return user;
    if (selector.startsWith("input#password")) return secret;
    if (selector === "button#login") return button;
    return captcha;
  }};
  const login = load("login", {window, top:window, URL, Event,
    location:{origin, pathname:"/core/auth/login/"}, document:{querySelector:()=>form}});
  login("https://other.example","alice","test",true);
  assert.equal(secret.value,"");
  login(origin,"alice","test",false);
  assert.equal(user.value,"alice");
  assert.equal(clicks,0);
  captcha = true;
  login(origin,"alice","test",true);
  assert.equal(clicks,0);
  captcha = false;
  login(origin,"alice","test",true);
  assert.equal(clicks,1);
  form.action = "https://other.example";
  login(origin,"alice","different",true);
  assert.equal(secret.value,"test");
  assert.equal(clicks,1);
});

test("JumpServer reads all pages and only returns account metadata", async () => {
  const window = {};
  const rows = [{name:"desktop", protocols:[{name:"rdp"}]}, {name:"linux", protocols:["ssh"]}];
  const fetch = async url => ({ok:true, json:async()=>url.endsWith("asset/") ?
    {permed_accounts:[{username:"alice",secret:"excluded"}],permed_protocols:["rdp"]} :
    {results:[rows.shift()],next:!!rows.length,count:2}});
  const read = load("assets", {window, fetch, location:{origin}, document:{cookie:""}});
  await read("list", origin);
  assert.deepEqual(Array.from(window.list.assets, a=>a.windows),[true,false]);
  await read("detail", origin, "asset");
  assert.equal(window.detail.accounts[0].username,"alice");
  assert.equal(window.detail.accounts[0].secret,undefined);
});

test("Web login reports only the current remote socket to the asset tab", () => {
  const top = {document:{}};
  const window = {WebSocket: class {
    events = {};
    constructor(url) { this.url = url; }
    addEventListener(name, fn) { this.events[name] = fn; }
  }};
  const location = new URL(origin + "/luna/session/asset");
  load("web_status", {window, top, location, URL})(origin);
  new window.WebSocket("wss://jump.example:8443/other");
  assert.equal(top.document.title, undefined);
  const first = new window.WebSocket("wss://jump.example:8443/koko/ws/terminal/");
  assert.equal(top.document.title, "shellx-connector-opening");
  const next = new window.WebSocket("wss://jump.example:8443/koko/lion/ws/connect/");
  next.events.open();
  first.events.close();
  assert.equal(top.document.title, "shellx-connector-connected");
  next.events.close();
  assert.equal(top.document.title, "shellx-connector-disconnected");
});

test("Only the matching JumpServer websocket receives a one-time connector ticket", () => {
  for (const protocol of ["rdp", "ssh"]) {
    const rdp = protocol === "rdp";
    const path = rdp ? "/koko/lion/ws/connect/" : "/koko/ws/terminal/";
    const endpoint = "wss://jump.example:8443" + path;
    const document = {};
    const window = { WebSocket: class {
      events = {};
      constructor(url) { this.url = new URL(url); }
      addEventListener(name, fn) { this.events[name] = fn; }
    }};
    const location = new URL(origin + (rdp ? "/luna/lion/connect" : "/luna/koko/connect") + "?token=asset-id");
    const bridge = load("connector", {window,top:window,location,document,URL,URLSearchParams,
      setTimeout:()=>1,clearTimeout(){},clearInterval(){}});
    bridge({origin,id:"asset-id",ticket:"one-time",protocol});
    for (const wrong of [endpoint+"?token=other", "wss://other.example"+path+"?token=asset-id",
                         "wss://jump.example:8443/other?token=asset-id"]) {
      assert.equal(new window.WebSocket(wrong).url.searchParams.has("ticket"),false);
    }
    const url = endpoint+"?token=asset-id&width=1440";
    const sock = new window.WebSocket(url);
    assert.equal(sock.url.searchParams.get("ticket"),"one-time");
    assert.equal(sock.url.searchParams.get("width"),"1440");
    assert.equal(document.title,"shellx-connector-opening");
    sock.events.error();
    sock.events.close();
    assert.equal(document.title,"shellx-connector-socket-error");
    assert.equal(new window.WebSocket(url).url.searchParams.has("ticket"),false);
  }
});

test("Lion uploads keep scoped authorization after socket creation", () => {
  const window = {WebSocket:class {addEventListener(){}}, XMLHttpRequest:class {
    open(method,url) {this.url = new URL(url,origin);}
    addEventListener(event,fn){this[event]=fn;}
  }};
  let toast;
  const document = {createElement:()=>({style:{},remove(){}}),body:{appendChild:e=>toast=e}};
  const location = new URL(origin+"/luna/lion/connect?token=a");
  load("connector",{window,top:window,location,document,URL,URLSearchParams,setTimeout(){}})(
    {origin,id:"a",ticket:"scoped",protocol:"rdp"});
  new window.WebSocket("wss://"+location.host+"/koko/lion/ws/connect/?token=a");
  const path = "/koko/lion/api/tunnels/t/streams/0/backup%20file.zip?token=a";
  const request = (url,method="POST") => {
    const xhr = new window.XMLHttpRequest();
    xhr.open(method,url,true);
    return xhr;
  };
  for (const url of ["https://other.example"+path,path+"b","/other?token=a"])
    assert.equal(request(url).url.searchParams.has("ticket"),false);
  assert.equal(request(path,"GET").url.searchParams.has("ticket"),false);
  assert.equal(request(path+"&ticket=existing").url.searchParams.get("ticket"),"existing");
  for (const status of [201,401,403,413]) {
    const xhr = request(path);
    assert.equal(xhr.url.searchParams.get("ticket"),"scoped");
    xhr.status=status;
    xhr.load();
    if (status===201) assert.equal(toast,undefined);
    else assert.ok(toast.textContent.includes(String(status)) && !toast.textContent.includes("scoped"));
    assert.equal(document.title,"shellx-connector-opening");
  }
});
