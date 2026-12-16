#!/usr/bin/env node
// ABIX Panel Relay — Render version (Node http + ws).
// Phone --HTTPS--> Render server <--WSS-- agent (sandbox) --> 127.0.0.1:20092/owner
// Same protocol as ../worker.js + ../agent.cjs:
//   agent connects to /agent with `Authorization: Bearer <RELAY_SECRET>`
//   phone requests only under the random prefix path; everything else 404.
//   req-start / req-chunk / req-end  ->  res-start / res-chunk / res-end
// Env: PORT (Render sets it), RELAY_SECRET (required), PANEL_PREFIX (optional).
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const SECRET = process.env.RELAY_SECRET;
const PREFIX = "/" + (process.env.PANEL_PREFIX || "dxh8ke7ot5rkmq1jkssm6i2d4ewe").replace(/^\/+|\/+$/g, "");
const CHUNK = 512 * 1024; // base64 chars per frame, keeps frames small for zip uploads
const TIMEOUT_MS = 120000;
const MAX_BODY = 30 * 1024 * 1024;

if (!SECRET) { console.error("RELAY_SECRET not set"); process.exit(1); }

let agent = null; // WebSocket
const pending = new Map(); // id -> {resolve, reject, timer, status, headers, chunks[]}
let seq = 0;

function failAll(reason) {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
  pending.clear();
}

function onAgentMessage(data) {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch { return; }
  if (msg.type === "ping") { try { agent?.send(JSON.stringify({ type: "pong" })); } catch {} return; }
  const p = pending.get(msg.id);
  if (!p) return;
  if (msg.type === "res-start") { p.status = msg.status; p.headers = msg.headers || {}; }
  else if (msg.type === "res-chunk") p.chunks.push(msg.data);
  else if (msg.type === "res-end") {
    clearTimeout(p.timer); pending.delete(msg.id); p.resolve(p);
  } else if (msg.type === "res-error") {
    clearTimeout(p.timer); pending.delete(msg.id); p.reject(new Error(msg.error || "agent error"));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://relay.local");

  // Keep-alive health: no auth, answers even if agent offline so
  // external pings keep the free Render instance awake.
  if (url.pathname === "/health") {
    const body = JSON.stringify({ ok: true, agent: !!(agent && agent.readyState === agent.OPEN), ts: Date.now() });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(req.method === "HEAD" ? undefined : body);
  }

  // Public user site: / and /site* ; owner panel: random prefix only.
  // Everything else (incl. /owner) 404s.
  const isPanel = url.pathname === PREFIX || url.pathname.startsWith(PREFIX + "/");
  const isSite = url.pathname === "/" || url.pathname === "/site" || url.pathname.startsWith("/site/");
  if (!isPanel && !isSite) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  if (!agent || agent.readyState !== agent.OPEN) {
    res.writeHead(502, { "content-type": "text/plain" });
    return res.end("ABIX panel agent offline. Try again in a minute.");
  }

  const chunks = [];
  let size = 0;
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) { res.writeHead(413); return res.end("too large"); }
      chunks.push(c);
    }
  } catch { res.writeHead(400); return res.end("bad request"); }
  const bodyBuf = Buffer.concat(chunks);

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (["host", "content-length", "connection", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"].includes(k)) continue;
    headers[k] = v;
  }
  const path = (isPanel
    ? "/owner" + url.pathname.slice(PREFIX.length)
    : url.pathname === "/" ? "/site" : url.pathname) + url.search;
  const id = String(++seq) + "-" + Date.now().toString(36);

  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("timeout")); }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer, status: 502, headers: {}, chunks: [] });
  });

  const b64 = bodyBuf.length ? bodyBuf.toString("base64") : "";
  try {
    agent.send(JSON.stringify({ type: "req-start", id, method: req.method, path, headers, bodyLen: b64.length }));
    for (let i = 0; i < b64.length; i += CHUNK)
      agent.send(JSON.stringify({ type: "req-chunk", id, data: b64.slice(i, i + CHUNK) }));
    agent.send(JSON.stringify({ type: "req-end", id }));
  } catch (e) {
    const p = pending.get(id);
    if (p) { clearTimeout(p.timer); pending.delete(id); }
    res.writeHead(502, { "content-type": "text/plain" });
    return res.end("Relay error: " + e.message);
  }

  try {
    const r = await result;
    let body = r.chunks.length ? Buffer.from(r.chunks.join(""), "base64") : Buffer.alloc(0);
    const ct = r.headers["content-type"] || r.headers["Content-Type"] || "";
    if (isPanel && body.length && /text|html|javascript|json/.test(ct)) {
      body = Buffer.from(
        body.toString("utf8").split("/owner/").join(PREFIX + "/").split('"/owner"').join('"' + PREFIX + '"'),
        "utf8"
      );
    }
    const outHeaders = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (["content-length", "transfer-encoding", "connection"].includes(k.toLowerCase())) continue;
      const fix = (x) => (typeof x === "string" ? x.split("Path=/owner").join("Path=" + PREFIX) : x);
      outHeaders[k] = Array.isArray(v) ? v.map(fix) : fix(v);
    }
    outHeaders["content-length"] = String(body.length);
    res.writeHead(r.status, outHeaders);
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (e) {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("Relay error: " + e.message);
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://relay.local");
  if (url.pathname !== "/agent") { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); return socket.destroy(); }
  const auth = req.headers.authorization || "";
  const key = url.searchParams.get("key") || "";
  if (auth !== `Bearer ${SECRET}` && key !== SECRET) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (agent) { try { agent.close(1000, "replaced"); } catch {} }
    agent = ws;
    console.log("[relay] agent connected");
    ws.on("message", onAgentMessage);
    const drop = () => { if (agent === ws) { agent = null; console.log("[relay] agent disconnected"); } failAll("agent disconnected"); };
    ws.on("close", drop);
    ws.on("error", drop);
    ws.send(JSON.stringify({ type: "hello-ack" }));
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`[relay] listening on ${PORT}, prefix ${PREFIX}`));
