#!/usr/bin/env node
/* scaredy-agent: send and receive files with Scaredy GmCat (scaredy.gmcat.io) from an AI agent or a script.
   Direct only: the file goes straight between the two devices over WebRTC; scaredy.gmcat.io only helps them find each
   other. The encrypted relay and Short links are for people in a browser, and the service refuses them to agents.
   Files are encrypted on this device (AES-GCM, the same format as the web page); the key is only in the link after "#".

   scaredy-agent send <file>... [--keep] [--wait <minutes>] [--json]
       Prints a link, waits for someone to open it, sends the files, then stops (or keeps sharing with --keep).
   scaredy-agent get <link> [--out <folder>] [--json]
       Receives every file from a Scaredy link (a Direct or Short link) into the folder (default: here).

   Exit codes: 0 done, 1 bad use, 2 direct connection couldn't be made, 3 the link ended, 4 other error.
   Counted by scaredy.gmcat.io (counts only, no IPs, names or sizes): the room, whether Direct connected, files moved.
   Claude for GmCat, 2026-12-03. AGPL-3.0, like Scaredy GmCat. */
import { RTCPeerConnection } from "node-datachannel/polyfill";
import nodeDataChannel from "node-datachannel";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const VERSION = "0.1.0";
const AGENT = { name: "scaredy-agent", version: VERSION };
const BASE = (process.env.SCAREDY_URL || "https://scaredy.gmcat.io").replace(/\/+$/, "");
const ICE = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"].map(urls => ({ urls }));
const T_LIST = 1, T_DATA = 2, T_DONE = 3, T_DATA2 = 4, CHUNK = 64 * 1024, CONNECT_TIMEOUT = 30000;
const CODE_RE = /^\/([2-9a-hjkmnp-z]{4})-?([2-9a-hjkmnp-z]{4})\/?$/;

const args = process.argv.slice(2), cmd = args.shift();
const flag = n => { const i = args.indexOf(n); if (i < 0) return false; args.splice(i, 1); return true; };
const opt = n => { const i = args.indexOf(n); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const JSON_OUT = flag("--json");
function say(event, fields = {}, text) {               // --json: one JSON object per line; otherwise plain words
  if (JSON_OUT) process.stdout.write(JSON.stringify({ event, ...fields }) + "\n");
  else if (text) process.stdout.write(text + "\n");
}
function quit(code, event, fields, text) { say(event, fields, text); cleanup().finally(() => process.exit(code)); }
let cleanups = [];
let finished = false;
async function cleanup() { finished = true; await Promise.race([Promise.all([...reports]), new Promise(r => setTimeout(r, 3000))]); const c = cleanups; cleanups = []; for (const f of c) { try { await f(); } catch { /* ignore */ } } try { nodeDataChannel.cleanup(); } catch { /* ignore */ } }
process.on("SIGINT", () => quit(4, "stopped", {}, "Stopped."));
process.on("SIGTERM", () => quit(4, "stopped", {}, "Stopped."));

const b64u = b => Buffer.from(b).toString("base64url");
const unb64u = s => new Uint8Array(Buffer.from(s, "base64url"));
const u32 = n => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, n); return a; };
const readU32 = a => new DataView(a.buffer, a.byteOffset, 4).getUint32(0);
function off8(id, off) { const a = new Uint8Array(12), v = new DataView(a.buffer); v.setUint32(0, id); v.setUint32(4, Math.floor(off / 4294967296)); v.setUint32(8, off % 4294967296); return a; }
const importKey = raw => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
async function seal(key, type, payload) {
  const plain = new Uint8Array(1 + payload.byteLength); plain[0] = type; plain.set(new Uint8Array(payload), 1);
  const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const out = new Uint8Array(12 + ct.byteLength); out.set(iv, 0); out.set(ct, 12); return out.buffer;
}
async function unseal(key, buf) {
  const a = new Uint8Array(buf), p = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: a.slice(0, 12) }, key, a.slice(12)));
  return { type: p[0], data: p.slice(1) };
}
async function api(method, p, body) {               // never sends an Origin header: the service treats this as an agent
  const r = await fetch(BASE + "/api/" + p, { method, headers: { "Content-Type": "application/json", "User-Agent": "scaredy-agent/" + VERSION }, body: body == null ? undefined : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || "Scaredy answered " + r.status); e.status = r.status; e.code = d.code; throw e; }
  return d;
}
const reports = new Set();                           // finished before quitting, so the last count isn't lost
function report(room, token, event) { const r = api("POST", room + "/report", { token, event }).catch(() => {}); reports.add(r); r.finally(() => reports.delete(r)); return r; }
function poller(room, token, onMsgs, onGone) {
  let stopped = false;
  (async function loop() {
    while (!stopped) {
      try { const d = await api("GET", room + "/poll?token=" + encodeURIComponent(token)); if (!stopped) await onMsgs(d); }
      catch (e) { if (stopped) return; if ([403, 404, 409].includes(e.status)) { stopped = true; onGone(e); return; } await new Promise(r => setTimeout(r, 2000)); }
    }
  })();
  return { stop() { stopped = true; } };
}
const size = n => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(1) + " MB" : (n / 1073741824).toFixed(2) + " GB";

/* ------------------------------------------------------------------ send ------------------------------------------------------------------ */
async function send(paths) {
  const keep = flag("--keep"), waitMin = Number(opt("--wait") || 30);
  if (!paths.length) return quit(1, "error", { error: "no files" }, "Usage: scaredy-agent send <file>... [--keep] [--wait <minutes>] [--json]");
  const files = [];
  for (const [i, p] of paths.entries()) {
    let st; try { st = await fsp.stat(p); } catch { return quit(1, "error", { error: "not found", file: p }, "Can't find " + p); }
    if (!st.isFile()) return quit(1, "error", { error: "not a file", file: p }, p + " isn't a file (zip a folder first).");
    files.push({ id: i + 1, path: p, name: path.basename(p), size: st.size });
  }
  const raw = crypto.getRandomValues(new Uint8Array(16)), key = await importKey(raw);
  let room, token;
  try { ({ room, token } = await api("POST", "rooms", { mode: "direct", fallback: false, agent: AGENT })); }
  catch (e) { return quit(4, "error", { error: e.message, code: e.code }, "Couldn't start: " + e.message); }
  cleanups.push(() => api("POST", room + "/close", { token }));
  const link = BASE + "/#" + room + "." + b64u(raw);
  say("link", { link, files: files.map(f => ({ name: f.name, size: f.size })) },
    "Share this link. It works while this keeps running:\n  " + link + "\n" + files.map(f => "  - " + f.name + " (" + size(f.size) + ")").join("\n"));

  const people = {}; let anyoneConnected = false, doneOnce = false;
  const waitTimer = setTimeout(() => { if (!Object.keys(people).length) quit(3, "timeout", { minutes: waitMin }, "Nobody opened the link in " + waitMin + " minutes. Stopped sharing."); }, waitMin * 60000);
  const listFrame = () => seal(key, T_LIST, new TextEncoder().encode(JSON.stringify({ files: files.map(f => ({ id: f.id, name: f.name, size: f.size, type: "application/octet-stream" })) })));
  const signal = (to, data) => api("POST", room + "/send", { token, to, data });

  function offer(pid) {
    const old = people[pid]; if (old && old.pc) try { old.pc.close(); } catch { /* ignore */ }
    const pc = new RTCPeerConnection({ iceServers: ICE }), cid = Date.now() % 1e9;
    const dc = pc.createDataChannel("files", { ordered: true }); dc.binaryType = "arraybuffer"; dc.bufferedAmountLowThreshold = 1024 * 1024;
    const p = people[pid] = { pc, dc, cid, ice: [], queue: [], from: {}, got: new Set(old ? old.got : []), sending: false, open: false };
    pc.onicecandidate = e => { if (e.candidate) signal(pid, { type: "ice", c: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate, cid }).catch(() => {}); };
    p.timer = setTimeout(() => { if (!p.open) failed(pid, "never opened"); }, CONNECT_TIMEOUT);
    dc.onopen = async () => {
      clearTimeout(p.timer); p.open = true;
      if (!anyoneConnected) { anyoneConnected = true; report(room, token, "connected"); }
      say("connected", { peer: pid }, "Connected directly to someone. Sending when they ask…");
      dc.send(await listFrame());
    };
    dc.onmessage = e => {
      if (typeof e.data !== "string") return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === "get") { for (const id of m.ids || []) { if (m.from && m.from[id] > 0) p.from[id] = +m.from[id]; if (!p.queue.includes(id)) p.queue.push(id); } pump(pid); }
      else if (m.type === "got") gotOne(pid, m.id);
    };
    dc.onclose = () => { if (people[pid] === p && p.open && !p.left && !finished) say("dropped", { peer: pid }, "The connection to them dropped. They can open the link again."); };
    pc.createOffer().then(o => pc.setLocalDescription(o)).then(() => signal(pid, { type: "offer", sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, cid, spare: false }))
      .catch(() => failed(pid, "offer"));
  }
  function failed(pid, why) {
    const p = people[pid]; if (!p || p.failed) return; p.failed = true;
    try { p.pc.close(); } catch { /* ignore */ }
    report(room, token, "failed");
    say("direct_failed", { peer: pid, why }, "Couldn't connect directly to them (a network between you blocks it). Scaredy's relay is for people in a browser, so they can ask you to share the file another way, or open scaredy.gmcat.io themselves.");
    if (!keep && !anyoneConnected) quit(2, "stopped", {}, "Stopped sharing.");
  }
  async function pump(pid) {
    const p = people[pid]; if (!p || p.sending) return;
    const id = p.queue.shift(); if (id == null) return;
    const f = files.find(x => x.id === id); if (!f) return pump(pid);
    p.sending = true;
    try { await sendFile(p, f, p.from[id] || 0); delete p.from[id]; } catch (e) { say("send_error", { peer: pid, file: f.name, error: e.message }, "Stopped sending " + f.name + ": " + e.message); }
    p.sending = false; pump(pid);
  }
  async function sendFile(p, f, start) {
    const dc = p.dc, idb = u32(f.id); let off = start > 0 && start <= f.size ? start : 0;
    const fh = await fsp.open(f.path, "r"); say("sending", { file: f.name, from: off }, "Sending " + f.name + "…");
    try {
      while (off < f.size) {
        if (dc.readyState !== "open") throw new Error("the connection closed");
        if (dc.bufferedAmount > 4 * 1024 * 1024) { await new Promise(r => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; r(); }; setTimeout(r, 500); }); continue; }
        const len = Math.min(CHUNK, f.size - off), buf = Buffer.alloc(len), { bytesRead } = await fh.read(buf, 0, len, off);
        if (bytesRead !== len) throw new Error("couldn't read the file");
        const body = new Uint8Array(12 + len); body.set(off8(f.id, off), 0); body.set(buf, 12);
        dc.send(await seal(key, T_DATA2, body)); off += len;
      }
      dc.send(await seal(key, T_DONE, idb));
    } finally { await fh.close(); }
  }
  function gotOne(pid, id) {
    const p = people[pid]; if (!p) return;
    const f = files.find(x => x.id === +id); if (!f) return;     // older pages send no id: count by order instead
    if (!p.got.has(f.id)) { p.got.add(f.id); report(room, token, "sent"); say("delivered", { peer: pid, file: f.name }, "✓ They have " + f.name + "."); }
    if (files.every(x => p.got.has(x.id)) && !doneOnce) {
      doneOnce = true;
      if (!keep) quit(0, "done", { peer: pid }, "All files delivered. Stopped sharing; the link has vanished.");
      else say("done", { peer: pid }, "All files delivered to them. Still sharing (--keep). Press Ctrl+C to stop.");
    }
  }
  const poll = poller(room, token, async d => {
    for (const m of d.msgs || []) {
      if (m.type === "join") { clearTimeout(waitTimer); say("joined", { peer: m.peer }, "Someone opened the link. Connecting directly…"); offer(m.peer); continue; }
      const p = people[m.from], x = m.data; if (!p || !x) continue;
      if (x.cid && x.cid !== p.cid) continue;                     // a message for an older connection
      if (x.type === "answer") { try { await p.pc.setRemoteDescription(x.sdp); for (const c of p.ice) await p.pc.addIceCandidate(c).catch(() => {}); p.ice = []; } catch { /* ignore */ } }
      else if (x.type === "ice" && x.c) { if (p.pc.remoteDescription) p.pc.addIceCandidate(x.c).catch(() => {}); else p.ice.push(x.c); }
      else if (x.type === "get") { /* relay-only message; Direct asks over the data channel */ }
      else if (x.type === "got") gotOne(m.from, x.id);
      else if (x.type === "bye") { p.left = true; say("left", { peer: m.from }, "They closed the page."); }
    }
  }, () => quit(3, "ended", {}, "The link ended."));
  cleanups.unshift(() => poll.stop());
}

/* ------------------------------------------------------------------ get ------------------------------------------------------------------ */
async function get(link) {
  const out = opt("--out") || ".";
  if (!link) return quit(1, "error", { error: "no link" }, "Usage: scaredy-agent get <link> [--out <folder>] [--json]");
  let u; try { u = new URL(link); } catch { return quit(1, "error", { error: "bad link" }, "That isn't a link."); }
  let room, keyB64 = null; const m = /^#([2-9a-hjkmnp-z]{8})\.([A-Za-z0-9_-]{16,64})$/.exec(u.hash), c = CODE_RE.exec(u.pathname);
  if (m) { room = m[1]; keyB64 = m[2]; } else if (c) room = c[1] + c[2]; else return quit(1, "error", { error: "bad link" }, "That doesn't look like a Scaredy GmCat link.");
  await fsp.mkdir(out, { recursive: true });
  let me, token, mode, key;
  try {
    const d = await api("POST", room + "/join", { agent: AGENT }); me = d.peer; token = d.token; mode = d.mode;
    if (mode === "relay") { await api("POST", room + "/send", { token, to: "sender", data: { type: "bye" } }).catch(() => {}); return quit(2, "relay_link", {}, "This link uses the encrypted relay, which is for people in a browser. Ask the sender for a Direct link, or open it in a browser."); }
    key = await importKey(unb64u(keyB64 || d.key || ""));
  } catch (e) { return quit(e.status === 404 ? 3 : 4, "error", { error: e.message, code: e.code }, e.message); }
  cleanups.push(() => api("POST", room + "/send", { token, to: "sender", data: { type: "bye" } }));
  say("joined", { room }, "Found the sender. Connecting directly…");

  let pc = null, dc = null, pendingIce = [], list = [], everOpen = false; const items = {};
  const used = new Set();
  function target(name) {                                        // a safe file name in the folder, never overwriting
    let base = path.basename(String(name)).replace(/[\x00-\x1f<>:"/\\|?*]/g, "_").replace(/^\.+/, "_").slice(0, 200) || "file";
    let p = path.join(out, base), n = 1; const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
    while (fs.existsSync(p) || used.has(p)) p = path.join(out, stem + " (" + n++ + ")" + ext);
    used.add(p); return p;
  }
  const sendCtl = obj => { if (dc && dc.readyState === "open") dc.send(JSON.stringify(obj)); else api("POST", room + "/send", { token, to: "sender", data: obj }).catch(() => {}); };
  const failTimer = setTimeout(() => { if (!everOpen) { report(room, token, "failed"); quit(2, "direct_failed", {}, "Couldn't connect directly to the sender (a network between you blocks it). Scaredy's relay is for people in a browser: open the link in a browser instead, or ask for the file another way."); } }, CONNECT_TIMEOUT + 10000);
  function askAll() {
    const want = list.filter(f => !items[f.id] || items[f.id].state !== "done"); if (!want.length) return;
    const from = {}; want.forEach(f => { const it = items[f.id] || (items[f.id] = { meta: f, got: 0, state: "new" }); from[f.id] = it.got; it.state = "queued"; });
    sendCtl({ type: "get", ids: want.map(f => f.id), from });
  }
  function finishedAll() { return list.length && list.every(f => items[f.id] && (items[f.id].state === "done" || items[f.id].state === "skipped")); }
  async function handle(f) {
    if (f.type === T_LIST) {
      list = JSON.parse(new TextDecoder().decode(f.data)).files || [];
      say("files", { files: list.map(x => ({ name: x.name, size: x.size })) }, "Files: " + list.map(x => x.name + " (" + size(x.size) + ")").join(", "));
      if (!list.length) say("empty", {}, "The sender's list is empty for now. Waiting…");
      askAll(); return;
    }
    let id = readU32(f.data), it = items[id]; if (!it || (it.state !== "queued" && it.state !== "receiving")) return;
    if (f.type === T_DATA2 || f.type === T_DATA) {
      let at = it.got, bytes;
      if (f.type === T_DATA2) { const v = new DataView(f.data.buffer, f.data.byteOffset + 4, 8); at = v.getUint32(0) * 4294967296 + v.getUint32(4); bytes = f.data.subarray(12); }
      else bytes = f.data.subarray(4);
      if (at === 0 && it.got > 0) it.got = 0;                     // the sender restarted the file from the beginning
      if (at !== it.got) return;                                  // never write a piece in the wrong place
      if (!it.fh) { it.path = it.path || target(it.meta.name); it.fh = await fsp.open(it.path, it.got ? "r+" : "w"); say("receiving", { file: it.meta.name, to: it.path }, "Receiving " + it.meta.name + "…"); }
      it.state = "receiving"; await it.fh.write(bytes, 0, bytes.byteLength, at); it.got += bytes.byteLength; return;
    }
    if (f.type === T_DONE) {
      if (it.fh) { await it.fh.close(); it.fh = null; }
      if (it.got !== it.meta.size) { say("incomplete", { file: it.meta.name }, it.meta.name + " arrived incomplete; asking again."); it.got = 0; it.state = "new"; askAll(); return; }
      if (!it.path) { it.path = target(it.meta.name); await fsp.writeFile(it.path, ""); }   // an empty file
      it.state = "done"; sendCtl({ type: "got", id }); report(room, token, "received");
      say("saved", { file: it.meta.name, path: path.resolve(it.path), size: it.meta.size }, "✓ Saved " + path.resolve(it.path));
      if (finishedAll()) quit(0, "done", { files: list.filter(x => items[x.id].state === "done").map(x => path.resolve(items[x.id].path)) }, "All files received. Nothing was left on any server.");
    }
  }
  function attach(ch) {
    dc = ch; dc.binaryType = "arraybuffer"; let chain = Promise.resolve();
    const opened = () => { if (!everOpen) { everOpen = true; clearTimeout(failTimer); report(room, token, "connected"); say("connected", {}, "Connected directly. Receiving…"); } };
    ch.onopen = opened; if (ch.readyState === "open") opened();
    ch.onmessage = ev => { if (typeof ev.data === "string" || dc !== ch) return; const buf = ev.data; chain = chain.then(() => unseal(key, buf)).then(fr => dc === ch && handle(fr)).catch(() => quit(4, "bad_key", {}, "This link's key doesn't fit. Check the whole link was copied, including the part after #.")); };
    ch.onclose = () => { if (dc === ch && !finished) { dc = null; Object.values(items).forEach(it => { if (it.state === "receiving" || it.state === "queued") it.state = "new"; }); say("dropped", {}, "The connection dropped. Waiting for the sender to reconnect…"); } };
  }
  async function answer(sdp, cid) {
    if (pc) { try { pc.close(); } catch { /* ignore */ } }
    const mine = pc = new RTCPeerConnection({ iceServers: ICE });
    pc.onicecandidate = e => { if (e.candidate) api("POST", room + "/send", { token, to: "sender", data: { type: "ice", c: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate, cid } }).catch(() => {}); };
    pc.ondatachannel = e => { if (pc === mine) attach(e.channel); };
    try {
      await pc.setRemoteDescription(sdp); for (const c2 of pendingIce) await pc.addIceCandidate(c2).catch(() => {}); pendingIce = [];
      await pc.setLocalDescription(await pc.createAnswer());
      await api("POST", room + "/send", { token, to: "sender", data: { type: "answer", sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, cid } });
    } catch { /* the timer reports a failure */ }
  }
  const poll = poller(room, token, async d => {
    for (const msg of d.msgs || []) {
      const x = msg.data || {};
      if (x.type === "offer" && !x.spare) await answer(x.sdp, x.cid);
      else if (x.type === "ice" && x.c) { if (pc && pc.remoteDescription) pc.addIceCandidate(x.c).catch(() => {}); else pendingIce.push(x.c); }
      else if (x.type === "skip") { const it = items[+x.id]; if (it) { it.state = "skipped"; say("skipped", { file: it.meta.name }, "The sender couldn't read " + it.meta.name + "."); if (finishedAll()) quit(0, "done", {}, "Done (some files were skipped)."); } }
      else if (x.type === "again") { Object.values(items).forEach(it => { if (it.state !== "done" && it.state !== "skipped") it.state = "new"; }); say("reconnecting", {}, "The sender's page reloaded. Reconnecting…"); }
      else if (x.type === "failed") quit(3, "sender_stopped", {}, "The sender's page stopped sending.");
    }
  }, () => quit(3, "ended", {}, finishedAll() ? "Done." : "The sender stopped sharing before everything arrived."));
  cleanups.unshift(() => poll.stop());
}

if (cmd === "send") send(args.filter(a => !a.startsWith("--")));
else if (cmd === "get") get(args[0]);
else if (cmd === "--version" || cmd === "version") console.log(VERSION);
else {
  console.log("scaredy-agent " + VERSION + ": send files with Scaredy GmCat, Direct only (straight between devices).\n\n" +
    "  scaredy-agent send <file>... [--keep] [--wait <minutes>] [--json]\n  scaredy-agent get <link> [--out <folder>] [--json]\n\n" +
    "The person on the other side can just open the link in a browser. More: https://scaredy.gmcat.io/agents/");
  process.exit(cmd ? 1 : 0);
}
