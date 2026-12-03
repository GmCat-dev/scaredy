/* Scaredy GmCat (scaredy.gmcat.io; Claude, 2026-11-19, v2 2026-11-20). Send files without leaving them on anyone's server.
   Sender: picks files, gets a link, keeps this page open; can add or remove files while waiting (the list updates live).
   Receiver: opens the link; files come straight from the sender's page:
     - Direct: a browser-to-browser WebRTC data channel (our server only helps them find each other); link = /#room.key
     - Encrypted relay: locked pieces pass through our server, which hands each one over once and keeps nothing; /#room.key
     - Short link: like Direct, but the link is just /k7m2-x9pq; the key is handed over by our server (memory only) on join
   Files are encrypted here with AES-GCM. Frames: [type][payload] -> [12-byte IV][ciphertext].
     T_LIST: the file list {files:[{id,name,size,type}]}   T_DATA: [4-byte id][bytes]   T_DONE: [4-byte id]
     T_DATA2 (v12): [4-byte id][8-byte offset][bytes], used when the receiver's "get" carries "from" (it can resume a file
     where it stopped after a dropped connection; a piece at the wrong offset is never written)
   Server side: gmcat-scaredy/rooms.py. Look and words: blend of Pixel's and Claude's takes. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var ICE = [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }];
  var DC_CHUNK = 64 * 1024, RELAY_CHUNK = 1024 * 1024, CONNECT_TIMEOUT = 25000, FALLBACK_AFTER = 12000, STALL = 15000;
  var T_LIST = 1, T_DATA = 2, T_DONE = 3, T_DATA2 = 4, RECONNECTS = 6, RECONNECT_WAIT = 15000, SPARE_WAIT = 20000;
  var ART = { ghost: "/img/scaredy-ghost.png", peeking: "/img/scaredy-peeking.png", shy: "/img/scaredy-shy.png", sweat: "/img/scaredy-sweat.png",
              relieved: "/img/scaredy-relieved.png", thumbs: "/img/scaredy-thumbs.png", sad: "/img/scaredy-sad.png", eek: "/img/scaredy-eek.png" };
  var ALT = { ghost: "Ghost GmCat", peeking: "GmCat peeking", shy: "Shy GmCat", sweat: "GmCat shaking nervously", relieved: "Relieved GmCat",
              thumbs: "GmCat giving a thumbs up", sad: "Sad GmCat", eek: "GmCat with a paw over its mouth" };
  Object.keys(ART).forEach(function (k) { var i = new Image(); i.src = ART[k]; });
  var CODE_RE = /^\/([2-9a-hjkmnp-z]{4})-?([2-9a-hjkmnp-z]{4})\/?$/;

  $("theme").addEventListener("click", function () {
    var dark = document.documentElement.getAttribute("data-theme") !== "dark";
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    try { localStorage.setItem("scaredy-theme", dark ? "dark" : "light"); } catch (e) { /* private mode */ }
  });

  /* ---------- helpers ---------- */
  function size(n) { if (n < 1024) return n + " B"; if (n < 1048576) return (n / 1024).toFixed(0) + " KB"; if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB"; return (n / 1073741824).toFixed(2) + " GB"; }
  function b64u(bytes) { var s = ""; bytes.forEach(function (b) { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
  function unb64u(s) { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function api(method, path, body, headers) {
    return fetch("/api/" + path, { method: method, headers: Object.assign({ "Content-Type": "application/json" }, headers || {}), body: body == null ? undefined : JSON.stringify(body), cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { var e = new Error(d.error || "Something went wrong (" + r.status + ")."); e.status = r.status; e.code = d.code; throw e; } return d; }); });
  }
  function ask(title, text, ok) {
    return new Promise(function (resolve) {
      var d = $("ask"), settled = false; $("ask-title").textContent = title; $("ask-text").textContent = text; $("ask-yes").textContent = ok;
      function done(v) { if (settled) return; settled = true; if (d.open) d.close(); resolve(v); }
      $("ask-yes").onclick = function () { done(true); }; $("ask-no").onclick = function () { done(false); };
      d.onclose = function () { done(false); }; d.onclick = function (e) { if (e.target === d) done(false); };
      d.showModal(); $("ask-no").focus();
    });
  }
  function mood(imgId, catId, name, extra) { var img = $(imgId), cat = $(catId); img.src = ART[name]; img.alt = ALT[name]; cat.classList.toggle("wobble", extra === "wobble"); }
  function icon(name) {
    var x = (String(name).split(".").pop() || "").toLowerCase();
    return /^(png|jpe?g|gif|webp|avif|heic)$/.test(x) ? "🖼️" : /^(mp4|mov|webm|m4v|mkv)$/.test(x) ? "🎬" : /^(mp3|wav|m4a|ogg|flac)$/.test(x) ? "🎵" : /^(zip|7z|rar|gz|tar)$/.test(x) ? "🗜️" : /^pdf$/.test(x) ? "📕" : "📄";
  }
  function speedText(b) { return b < 1048576 ? Math.round(b / 1024) + " KB/s" : (b / 1048576).toFixed(1) + " MB/s"; }
  function leftText(secs) {   /* v19: rough time left (v20: shared by sender + receiver) */
    if (!isFinite(secs) || secs < 0) return "";
    if (secs < 10) return "a few sec left";
    if (Math.round(secs / 5) * 5 < 60) return "about " + Math.round(secs / 5) * 5 + " sec left";
    if (Math.round(secs / 60) < 60) return "about " + Math.max(1, Math.round(secs / 60)) + " min left";
    var h = Math.floor(secs / 3600), m = Math.round((secs - h * 3600) / 60); if (m === 60) { h++; m = 0; }
    return "about " + h + " hr" + (m ? " " + m + " min" : "") + " left";
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function u32(n) { var a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, n); return a; }
  function readU32(a) { return new DataView(a.buffer, a.byteOffset, 4).getUint32(0); }
  function off8(id, off) { var a = new Uint8Array(12), v = new DataView(a.buffer); v.setUint32(0, id); v.setUint32(4, Math.floor(off / 4294967296)); v.setUint32(8, off % 4294967296); return a; }
  function cat2(a, b) { var o = new Uint8Array(a.byteLength + b.byteLength); o.set(new Uint8Array(a), 0); o.set(new Uint8Array(b), a.byteLength); return o.buffer; }

  /* ---------- the route strip doubles as progress (Pixel's idea) ---------- */
  function strip(id, frac, relay) {
    var el = $(id); if (!el) return; el.hidden = false;
    var st = el.querySelector(".strip"), f = Math.max(0, Math.min(1, frac || 0)), pct = Math.round(f * 100);
    st.classList.toggle("relay", !!relay); st.classList.toggle("idle", frac == null);
    st.querySelector(".sw-b").classList.remove("lit"); st.querySelector(".trail").classList.remove("fade");
    var mv = st.querySelector(".mover"); mv.textContent = "📄"; mv.style.left = pct + "%"; mv.classList.toggle("hop", !!relay && f > .42 && f < .58);
    st.querySelector(".trail").style.width = pct + "%";
  }
  function stripDone(id) {
    var el = $(id); if (!el) return; var st = el.querySelector(".strip");
    st.querySelector(".mover").style.left = "100%"; st.querySelector(".trail").style.width = "100%";
    st.querySelector(".sw-b").classList.add("lit"); st.querySelector(".mover").textContent = "✓";
    setTimeout(function () { st.querySelector(".trail").classList.add("fade"); }, 600);
    var bg = document.querySelector(".win-b"); if (bg) bg.classList.add("lit");
  }

  /* ---------- encryption ---------- */
  function importKey(raw) { return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]); }
  function seal(key, type, payload) {
    var plain = new Uint8Array(1 + payload.byteLength); plain[0] = type; plain.set(new Uint8Array(payload), 1);
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, plain).then(function (ct) { var out = new Uint8Array(12 + ct.byteLength); out.set(iv, 0); out.set(new Uint8Array(ct), 12); return out.buffer; });
  }
  function unseal(key, buf) {
    var a = new Uint8Array(buf);
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: a.slice(0, 12) }, key, a.slice(12)).then(function (p) { var b = new Uint8Array(p); return { type: b[0], data: b.slice(1) }; });
  }
  var enc = new TextEncoder(), dec = new TextDecoder();

  /* ---------- Keep: a copy of the sender's files in this browser (IndexedDB), so a refresh doesn't lose them (v3).
     Nothing leaves the device. Wiped on Stop sharing or ✕; copies left by a closed tab (no longer reachable: its link and
     session are gone) are wiped by any Scaredy page opened in this browser later: sender, receiver or how-to (v5). Open
     sender tabs say "still here" every 30 s, so a copy is never swept while its tab is open. ---------- */
  var Keep = (function () {
    var dbp = null, STALE = 30 * 60 * 1000;   // 30 min: a phone may pause a background tab for a while
    function open() {
      if (!dbp) dbp = new Promise(function (res, rej) {
        if (!window.indexedDB) { rej(new Error("no storage")); return; }
        var r; try { r = indexedDB.open("scaredy-keep", 1); } catch (e) { rej(e); return; }
        r.onupgradeneeded = function () { var db = r.result; db.createObjectStore("files", { keyPath: ["sid", "id"] }).createIndex("sid", "sid"); db.createObjectStore("sessions", { keyPath: "sid" }); };
        r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error || new Error("storage")); };
      });
      return dbp;
    }
    function run(stores, mode, fn) {
      return open().then(function (db) { return new Promise(function (res, rej) {
        var t = db.transaction(stores, mode), out = {}; fn(t, out);
        t.oncomplete = function () { res(out.v); }; t.onerror = t.onabort = function () { rej(t.error || new Error("storage")); };
      }); });
    }
    return {
      ok: function () { return open().then(function () { return true; }, function () { return false; }); },
      put: function (sid, f) { return run(["files", "sessions"], "readwrite", function (t) {
        t.objectStore("files").put({ sid: sid, id: f.id, name: f.file.name, type: f.file.type, lastModified: f.file.lastModified, blob: f.file });
        t.objectStore("sessions").put({ sid: sid, seen: Date.now() }); }); },
      del: function (sid, id) { return run(["files"], "readwrite", function (t) { t.objectStore("files").delete([sid, id]); }).catch(function () {}); },
      load: function (sid) { return run(["files"], "readonly", function (t, out) { var r = t.objectStore("files").index("sid").getAll(sid); r.onsuccess = function () { out.v = r.result || []; }; })
        .then(function (rows) { return (rows || []).sort(function (a, b) { return a.id - b.id; }).map(function (x) { return { id: x.id, file: new File([x.blob], x.name, { type: x.type || "", lastModified: x.lastModified || Date.now() }) }; }); })
        .catch(function () { return []; }); },
      wipe: function (sid) { return run(["files", "sessions"], "readwrite", function (t) {
        var fs = t.objectStore("files"), r = fs.index("sid").getAllKeys(sid); r.onsuccess = function () { (r.result || []).forEach(function (k) { fs.delete(k); }); };
        t.objectStore("sessions").delete(sid); }).catch(function () {}); },
      touch: function (sid) { return run(["sessions"], "readwrite", function (t) { t.objectStore("sessions").put({ sid: sid, seen: Date.now() }); }).catch(function () {}); },
      sweep: function (mine) { return run(["files", "sessions"], "readwrite", function (t) {      // copies from tabs closed a while ago
        var ss = t.objectStore("sessions"), fs = t.objectStore("files"), live = {}; live[mine] = 1;
        var r = ss.getAll(); r.onsuccess = function () {
          (r.result || []).forEach(function (s) { if (s.sid !== mine && Date.now() - s.seen > STALE) ss.delete(s.sid); else live[s.sid] = 1; });
          var k = fs.getAllKeys(); k.onsuccess = function () { (k.result || []).forEach(function (key) { if (!live[key[0]]) fs.delete(key); }); };
        }; }).catch(function () {}); }
    };
  })();

  /* ---------- Pipe (v11): a big received file goes straight into a browser download through /sw.js, piece by piece, so a
     phone never holds the whole file in memory (a 1.8 GB file crashed the tab partway). Small files, and browsers that
     can't do this (Safari/iPhone, windows without service workers), keep the old way: pieces in memory, saved at the end. ---------- */
  var Pipe = (function () {
    var MIN = 32 * 1024 * 1024, BATCH = 1024 * 1024, reg = null, ready = null, open = 0, pinger = null;
    var ua = navigator.userAgent;
    var apple = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) || (/Safari/.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg|FxiOS|Firefox/.test(ua));
    function init() {
      if (ready) return ready;
      if (apple || !("serviceWorker" in navigator) || !window.ReadableStream || !window.MessageChannel) return (ready = Promise.resolve(null));
      ready = Promise.race([
        navigator.serviceWorker.register("/sw.js").then(function () { return navigator.serviceWorker.ready; }),
        new Promise(function (res) { setTimeout(function () { res(null); }, 6000); })
      ]).then(function (r) { reg = r && r.active ? r : null; return reg; }, function () { return null; });
      return ready;
    }
    function hex() { return Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(16)), function (b) { return (b < 16 ? "0" : "") + b.toString(16); }).join(""); }
    function ping() {                                                 // keeps the worker awake while a download runs
      if (!pinger) pinger = setInterval(function () {
        if (!open) { clearInterval(pinger); pinger = null; return; }
        try { if (reg.active) reg.active.postMessage({ t: "ping" }); } catch (e) { /* ignore */ }
      }, 10000);
    }
    /* one file: write(bytes) as pieces arrive, end() when it's whole, abort() if it breaks (the browser then marks the
       download failed: an incomplete file is never left looking finished). onstate("started" | "cancel") */
    function sink(meta, onstate) {
      var ch = new MessageChannel(), id = hex(), buf = [], bufLen = 0, started = false, closed = false, waiting = [], held = 0;
      var frame = document.createElement("iframe"); frame.hidden = true; frame.title = "download";
      function post(m) { if (m instanceof ArrayBuffer) ch.port1.postMessage(m, [m]); else ch.port1.postMessage(m); }
      function queue(m) { if (started) post(m); else { waiting.push(m); if (m instanceof ArrayBuffer) held += m.byteLength; } }
      function flush() {
        if (!bufLen) return; var out = new Uint8Array(bufLen), o = 0;
        buf.forEach(function (p) { out.set(p, o); o += p.byteLength; }); buf = []; bufLen = 0; queue(out.buffer);
      }
      function finish(now) { open = Math.max(0, open - 1); if (now) frame.remove(); else setTimeout(function () { frame.remove(); }, 60000); }
      ch.port1.onmessage = function (m) {
        var d = m.data || {};
        if (d.t === "ready") openFrame();                             // v14: the worker knows about this download now
        else if (d.t === "started") { started = true; waiting.forEach(post); waiting = []; held = 0; onstate("started"); }
        else if (d.t === "cancel" && !closed) { closed = true; finish(true); onstate("cancel"); }
      };
      open += 1; ping();
      reg.active.postMessage({ t: "open", id: id, name: meta.name, size: meta.size }, [ch.port2]);
      var framed = false;
      function openFrame() { if (framed || closed) return; framed = true; frame.src = "/__dl/" + id + "/" + encodeURIComponent(meta.name); document.body.appendChild(frame); }
      setTimeout(openFrame, 3000);                                    // a worker from before v14 never says "ready"
      return {
        write: function (u8) { if (closed) return; buf.push(u8); bufLen += u8.byteLength; if (bufLen >= BATCH) flush(); },
        end: function () { if (closed) return; closed = true; flush(); queue("end"); finish(false); },
        abort: function () { if (closed) return; closed = true; buf = []; bufLen = 0; waiting = []; held = 0; if (started) post("abort"); finish(!started); },
        started: function () { return started; },
        held: function () { return held + bufLen; },                  // bytes waiting in this page because the download hasn't started yet
        take: function () {                                           // the download never started: hand back what's waiting, memory instead
          var out = waiting.filter(function (m) { return m instanceof ArrayBuffer; }).map(function (b) { return new Uint8Array(b); }).concat(buf);
          waiting = []; buf = []; bufLen = 0; held = 0; closed = true; finish(true); return out;
        }
      };
    }
    return { MIN: MIN, init: init, sink: sink };
  })();

  function poller(room, token, onMsgs, onGone) {
    var stopped = false;
    (function loop() {
      if (stopped) return;
      api("GET", room + "/poll?token=" + encodeURIComponent(token)).then(function (d) { if (!stopped) onMsgs(d); loop(); })
        .catch(function (e) { if (stopped) return; if (e.status === 404 || e.status === 403 || e.status === 409) { stopped = true; onGone(e); return; } setTimeout(loop, 2000); });
    })();
    return { stop: function () { stopped = true; } };
  }

  /* tip jar (2026-11-20): our server asks GmCat Pay for a checkout link; it opens in a new tab so sharing isn't interrupted */
  (function () {
    var d = $("tip"), usd = 3, busy = false;
    function pick(v) { usd = v; Array.prototype.forEach.call(d.querySelectorAll(".tip-amts button"), function (b) { b.classList.toggle("on", +b.getAttribute("data-usd") === v); }); $("tip-go").textContent = "Tip $" + v; }
    $("tip-open").addEventListener("click", function () { $("tip-err").hidden = true; d.showModal(); $("tip-go").focus(); });
    Array.prototype.forEach.call(d.querySelectorAll(".tip-amts button"), function (b) { b.addEventListener("click", function () { pick(+b.getAttribute("data-usd")); }); });
    $("tip-no").addEventListener("click", function () { d.close(); });
    d.addEventListener("click", function (e) { if (e.target === d) d.close(); });
    $("tip-go").addEventListener("click", function () {
      if (busy) return; busy = true; $("tip-go").disabled = true; $("tip-err").hidden = true;
      var w = window.open("", "_blank");                      // opened now, while the tap counts, so pop-up blockers allow it
      if (w) { try { w.document.title = "Opening GmCat Pay…"; w.document.body.textContent = "Opening GmCat Pay…"; } catch (e) { /* ignore */ } }
      api("POST", "tip", { usd: usd }).then(function (r) {
        if (w) { w.opener = null; w.location.replace(r.url); d.close(); }
        else location.href = r.url;                          // pop-ups blocked: go there in this tab
      }).catch(function (e) { if (w) w.close(); $("tip-err").textContent = e.message; $("tip-err").hidden = false; })
        .then(function () { busy = false; $("tip-go").disabled = false; });
    });
    if (/[?&]thanks=1/.test(location.search)) {
      $("thanks").hidden = false; setTimeout(function () { $("thanks").hidden = true; }, 6000);
      try { history.replaceState(null, "", location.pathname + location.hash); } catch (e) { /* ignore */ }
    }
  })();

  /* the ghost: tap three times for a "boo!" */
  var taps = [];
  $("hero-cat").addEventListener("click", function () {
    var t = Date.now(); taps = taps.filter(function (x) { return t - x < 1200; }); taps.push(t);
    if (taps.length >= 3) { taps = []; $("boo").hidden = false; setTimeout(function () { $("boo").hidden = true; }, 1400); }
  });

  /* dropping a file anywhere on the page: the sender's handler adds it; elsewhere the browser mustn't open it instead */
  var onPageDrop = null, dragDepth = 0;
  function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") !== -1; }
  document.addEventListener("dragover", function (e) { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = onPageDrop ? "copy" : "none"; } });
  document.addEventListener("dragenter", function (e) { if (hasFiles(e) && onPageDrop) { dragDepth++; document.body.classList.add("dragging"); } });
  document.addEventListener("dragleave", function () { if (dragDepth > 0 && --dragDepth === 0) document.body.classList.remove("dragging"); });
  document.addEventListener("drop", function (e) {
    if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
    if (onPageDrop && e.dataTransfer.files.length) onPageDrop(e.dataTransfer.files);
  });

  var hash = location.hash.replace(/^#/, ""), code = location.pathname.match(CODE_RE);
  if (/^[2-9a-hjkmnp-z]{8}\.[A-Za-z0-9_-]{20,}$/.test(hash)) receiver(hash.split(".")[0], hash.split(".")[1]);
  else if (code) receiver(code[1] + code[2], null);
  else sender();

  /* =====================================================================  SENDER  */
  function sender() {
    var files = [], nextId = 1, key = null, keyB64 = "", room = null, token = null, mode = "direct", fallback = true, poll = null, people = {}, count = 0, wakeLock = null, sharing = false, hiddenAt = 0, over = false;
    var title = document.title, sess = null, keepable = true, lastTouch = 0, keeping = {}, notKept = {};
    var SS = "scaredy-share";
    function err(m) { $("err").textContent = m || ""; $("err").hidden = !m; }
    function total() { return files.reduce(function (n, f) { return n + f.file.size; }, 0); }
    function fileById(id) { return files.filter(function (f) { return f.id === id; })[0]; }

    /* this tab's session (sessionStorage survives a refresh, not a closed tab): files are kept under its sid */
    function saveSess() {
      if (!sess) return;
      sess.nextId = nextId;
      if (sharing) { sess.room = room; sess.token = token; sess.key = keyB64; sess.mode = mode; sess.fallback = fallback; } else { delete sess.room; delete sess.token; delete sess.key; delete sess.mode; delete sess.fallback; }
      try { sessionStorage.setItem(SS, JSON.stringify(sess)); } catch (e) { /* private mode: no refresh safety */ }
    }
    try { sess = JSON.parse(sessionStorage.getItem(SS) || "null"); } catch (e) { sess = null; }
    if (!sess || !/^[a-z0-9]{12,}$/.test(sess.sid || "")) sess = { sid: Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(9)), function (b) { return (b % 36).toString(36); }).join("") + Date.now().toString(36), nextId: 1 };
    nextId = sess.nextId || 1;

    function keptLine() {
      var ids = files.map(function (f) { return f.id; });
      var busy = ids.filter(function (id) { return keeping[id]; }).length, bad = ids.filter(function (id) { return notKept[id]; }).length, t = "";
      if (!files.length) t = "";
      else if (!keepable) t = "⚠ Don't refresh this page: this browser can't keep your files through a refresh.";
      else if (busy) t = "Keeping a copy in this browser so a refresh won't lose " + (files.length === 1 ? "it" : "them") + "…";
      else if (bad) t = "⚠ This browser didn't have room to keep " + plural(bad, "file", "files") + " through a refresh. If you refresh, add " + (bad === 1 ? "it" : "them") + " again.";
      else t = "↻ Safe to refresh. A copy stays in this browser (only on your device) until you stop sharing.";
      ["kept-pick", "kept-share"].forEach(function (id) { var el = $(id); if (el) { el.textContent = t; el.hidden = !t; } });
    }
    function keepFile(f) {
      if (!keepable) return;
      keeping[f.id] = 1; keptLine();
      Keep.put(sess.sid, f).then(function () { delete notKept[f.id]; }, function () { notKept[f.id] = 1; Keep.del(sess.sid, f.id); })
        .then(function () { delete keeping[f.id]; keptLine(); });
    }
    function listHtml(ul, removable) {
      ul.innerHTML = ""; ul.hidden = !files.length;
      files.forEach(function (f) {
        var li = document.createElement("li");
        li.innerHTML = '<span class="ico"></span><span class="fn"><b></b><small></small></span>' + (removable ? '<button type="button" class="x" aria-label="Remove">✕</button>' : "");
        li.querySelector(".ico").textContent = icon(f.file.name); li.querySelector("b").textContent = f.file.name; li.querySelector("small").textContent = size(f.file.size);
        if (removable) { li.querySelector(".x").setAttribute("aria-label", "Remove " + f.file.name); li.querySelector(".x").addEventListener("click", function () { removeFile(f.id); }); }
        ul.appendChild(li);
      });
    }
    function showPicked() {
      listHtml($("pick-list"), true);
      $("drop").classList.toggle("has", files.length > 0);
      $("drop-main").innerHTML = files.length ? "<b>Add more files</b> or drop them here" : "<b>Pick files</b> or drop them here";
      $("drop-sub").textContent = files.length ? plural(files.length, "file", "files") + " · " + size(total()) : "They stay right here until someone opens the link.";
      $("file").value = ""; keptLine();
    }
    function addFiles(list) {
      if (over) return;
      Array.prototype.forEach.call(list || [], function (file) {
        if (!files.some(function (f) { return f.file.name === file.name && f.file.size === file.size && f.file.lastModified === file.lastModified; })) { var f = { id: nextId++, file: file }; files.push(f); keepFile(f); }
      });
      saveSess(); err(""); if (sharing) shareChanged(); else showPicked();
    }
    function removeFile(id) {
      files = files.filter(function (f) { return f.id !== id; }); delete notKept[id]; delete keeping[id];
      Keep.del(sess.sid, id);
      if (sharing) shareChanged(); else showPicked();
    }
    $("file").addEventListener("change", function () { addFiles($("file").files); });
    $("add-file").addEventListener("change", function () { addFiles($("add-file").files); $("add-file").value = ""; });
    onPageDrop = addFiles;                           // drop files anywhere on the page, before or while sharing (v3)
    ["drop", "drop-add"].forEach(function (zone) {
      ["dragenter", "dragover"].forEach(function (t) { $(zone).addEventListener(t, function (e) { if (!over) $(zone).classList.add("over"); }); });
      ["dragleave", "drop"].forEach(function (t) { $(zone).addEventListener(t, function () { $(zone).classList.remove("over"); }); });
    });

    /* "Make a private link" with no files: scroll back up to the file picker (it's off screen on phones) and nudge it (v4) */
    function nudgePick() {
      err("Pick at least one file first.");
      var d = $("drop"), still = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      $("drop-sub").textContent = "Pick a file first, then make your link.";
      window.scrollTo({ top: Math.max(0, d.getBoundingClientRect().top + window.pageYOffset - 90), behavior: still ? "auto" : "smooth" });
      d.classList.remove("nudge"); void d.offsetWidth; d.classList.add("nudge");
      setTimeout(function () { d.classList.remove("nudge"); }, 1200);
    }
    function syncFallback() { var v = (document.querySelector('input[name="mode"]:checked') || {}).value; $("fallback-row").hidden = v === "relay" || v === "short"; }   // Short link: never by itself (v6: our server holds its key)
    Array.prototype.forEach.call(document.querySelectorAll('input[name="mode"]'), function (r) { r.addEventListener("change", syncFallback); });
    syncFallback();
    $("start").addEventListener("click", function () {
      if (!files.length) { nudgePick(); return; }
      if (!window.crypto || !crypto.subtle || !window.RTCPeerConnection) { err("This browser can't do it. Try an up-to-date Chrome, Firefox, Edge or Safari."); return; }
      var v = (document.querySelector('input[name="mode"]:checked') || {}).value; mode = v === "relay" || v === "short" ? v : "direct";
      fallback = mode === "direct" && $("fallback").checked;
      $("start").disabled = true; err("");
      var raw = crypto.getRandomValues(new Uint8Array(16));
      keyB64 = b64u(raw);
      importKey(raw).then(function (k) { key = k; return api("POST", "rooms", mode === "short" ? { mode: mode, key: keyB64, fallback: fallback } : { mode: mode, fallback: fallback }); }).then(function (d) {
        room = d.room; token = d.token; openShare();
      }).catch(function (e) { $("start").disabled = false; err(e.message); });
    });
    (function () { var d = document.querySelector("details.qr"); if (d) d.addEventListener("toggle", function () {
      if (d.open) d.querySelector("summary").classList.remove("nudge"); });
      try { localStorage.removeItem("scaredy-qr-seen"); } catch (e) {} })();   /* v16 remembered the tap; v17 nudges again for every new link */
    function openShare() {
      sharing = true; saveSess();
      var link = mode === "short" ? location.origin + "/" + room.slice(0, 4) + "-" + room.slice(4) : location.origin + "/#" + room + "." + keyB64;
      $("link").value = link;
      $("mode-line").textContent = mode === "relay" ? "Encrypted relay: taking the encrypted shortcut. Still never stored." :
        mode === "short" ? "Short link: easy to type or say. The key passes through our server while you connect (never saved). If someone's network blocks it, you can choose to send theirs through our relay." :
        (fallback ? "Direct: straight between your browsers. If someone's network blocks it, they switch to the encrypted relay by themselves." : "Direct: straight between your browsers. If someone's network blocks it, you can switch them to the encrypted relay.");
      try { dropQR.draw($("qr"), link); } catch (e) { /* QR is optional */ }
      var qs = document.querySelector("details.qr summary");   /* v17: for every new link, keep nudging until its QR code is opened */
      if (qs) qs.parentNode.open = false;
      if (qs) { qs.classList.remove("nudge"); void qs.offsetWidth; qs.classList.add("nudge"); }
      strip("share-strip", null, mode === "relay");
      $("send").hidden = true; $("why").hidden = true; $("compare").hidden = true; $("share").hidden = false; window.scrollTo(0, 0);
      shareChanged(); keepAwake();
      poll = poller(room, token, onSignal, function (e) {
        if (e && e.code === "moved") ended("This link is now being shared from another tab or window.", "moved");
        else ended("This link vanished while this page was away. Your files are still here.", "vanished");
      });
    }

    /* coming back after a refresh: bring the kept files back and, if a link was open, carry on with the same link */
    function restore() {
      var s = sess, tries = 0;
      Keep.ok().then(function (ok) { keepable = ok; if (ok) { Keep.touch(s.sid); Keep.sweep(s.sid); } });
      var filesBack = Keep.load(s.sid).then(function (list) {
        files = list.concat(files.filter(function (f) { return !list.some(function (k) { return k.id === f.id; }); }));   // keep anything added meanwhile
        files.forEach(function (f) { if (f.id >= nextId) nextId = f.id + 1; });
      });
      if (!s.room || !s.token || !s.key) { filesBack.then(function () { if (files.length) { showPicked(); } }); return; }
      $("start").disabled = true; $("drop-sub").textContent = "Coming back to your link…";
      (function resume() {
        api("POST", s.room + "/resume", { token: s.token }).then(function (d) {
          room = s.room; token = s.token; mode = d.mode || s.mode; keyB64 = s.key; fallback = s.fallback !== false && mode === "direct";
          return Promise.all([importKey(unb64u(keyB64)), filesBack]).then(function (r) { key = r[0]; $("start").disabled = false; openShare(); });
        }).catch(function (e) {
          if (!e.status && ++tries < 5) { setTimeout(resume, 2000); return; }       // offline for a moment: try again
          sharing = false; saveSess();
          filesBack.then(function () { $("start").disabled = false; showPicked(); if (files.length) err("Your link ended while this page was away, but your files are still here. Make a new link to share them again."); });
        });
      })();
    }
    restore();
    setInterval(function () { if (keepable) Keep.touch(sess.sid); }, 30000);             // "this tab is still here", sharing or not (v5)
    setInterval(function () { if (keepable) Keep.sweep(sess.sid); }, 5 * 60000);         // copies from tabs closed meanwhile
    window.addEventListener("pageshow", function (e) { if (e.persisted && sharing) location.reload(); });   // back from the browser's page cache

    /* the list changed while sharing: redraw it and tell everyone connected */
    function shareChanged() {
      listHtml($("share-list"), true);
      $("what").textContent = files.length ? plural(files.length, "file", "files") + " · " + size(total()) : "No files right now. Add some, or anyone opening the link will see an empty list.";
      Object.keys(people).forEach(function (pid) { sendList(pid); });
    }
    function viaRelay(p) { return mode === "relay" || !!(p && p.relay); }
    function listPayload() { return enc.encode(JSON.stringify({ files: files.map(function (f) { return { id: f.id, name: f.file.name, size: f.file.size, type: f.file.type || "application/octet-stream" }; }) })); }
    function sendList(pid) {
      var p = people[pid]; if (!p || p.stopped) return;
      seal(key, T_LIST, listPayload()).then(function (b) { if (viaRelay(p)) return relayPut(pid, b); if (p.dc && p.dc.readyState === "open") p.dc.send(b); })
        .catch(function () { if (p.relayBroken) relayGaveUp(pid); });   // even the file list couldn't get through: tell them (v8)
    }

    function keepAwake() {
      var plain = "The link only works while this page is open and online. On a phone, keep the screen on.";
      if (!navigator.wakeLock) { $("keep-msg").textContent = plain; return; }
      navigator.wakeLock.request("screen").then(function (l) { wakeLock = l; l.addEventListener("release", function () { wakeLock = null; }); $("keep-msg").textContent = "The link only works while this page is open and online. Your screen will stay on while you share."; })
        .catch(function () { $("keep-msg").textContent = plain; });
    }
    document.addEventListener("visibilitychange", function () {
      if (!sharing) return;
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); document.title = "Don't leave me! 👻"; $("share-cat").classList.add("faded"); }
      else {
        document.title = title; $("share-cat").classList.remove("faded"); if (!wakeLock) keepAwake();
        var busy = Object.keys(people).some(function (pid) { return people[pid].busy; });
        if (hiddenAt && Date.now() - hiddenAt > 4000 && busy) $("keep-msg").textContent = "Welcome back! If your phone paused this page, downloads carry on where they stopped once it's back.";
      }
    });
    window.addEventListener("pagehide", function () {
      // "soon": a refresh comes back within a few seconds and keeps the link; a closed page doesn't, and the link vanishes
      if (room && token && sharing) fetch("/api/" + room + "/close", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: token, soon: true }) }).catch(function () {});
    });
    $("copy").addEventListener("click", function () {
      var t = $("link").value;
      (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () {
        $("copy").textContent = "Got it. Don't get spooked."; $("share-cat").classList.add("rise");
        setTimeout(function () { $("copy").textContent = "Copy link"; $("share-cat").classList.remove("rise"); }, 2000);
      }).catch(function () { $("link").select(); });
    });
    $("stop").addEventListener("click", function () {
      ask("Stop sharing?", "The link vanishes straight away. Anyone still downloading will be cut off.", "Stop sharing").then(function (yes) {
        if (!yes) return; api("POST", room + "/close", { token: token }).catch(function () {}); ended("You stopped sharing. The link has vanished, and the copy kept in this browser is wiped.", "stopped");
      });
    });
    function ended(msg, how) {
      sharing = false; over = true; document.title = title; if (poll) poll.stop();
      if (how === "stopped") { Keep.wipe(sess.sid); try { sessionStorage.removeItem(SS); } catch (e) { /* ignore */ } }
      else if (how === "moved") { try { sessionStorage.removeItem(SS); } catch (e) { /* ignore */ } }   // the other page owns it now
      else saveSess();          // vanished: keep the files so "Share these files again" can use them
      $("drop-add").hidden = true; $("kept-share").hidden = true;
      Object.keys(people).forEach(function (pid) { var p = people[pid]; p.stopped = true; if (p.pc) try { p.pc.close(); } catch (e) { /* ignore */ } });
      if (wakeLock) wakeLock.release().catch(function () {});
      $("keep").innerHTML = "👻 <b>Not sharing.</b> "; $("keep").appendChild(document.createTextNode(msg));
      $("stop").hidden = true; $("copy").disabled = true; $("share-title").textContent = "This link is already a ghost."; $("share-tag").textContent = "Make a new one whenever you're ready.";
      listHtml($("share-list"), false);
      mood("share-img", "share-cat", Object.keys(people).some(function (pid) { return people[pid].got > 0; }) ? "thumbs" : "ghost");
      var again = document.createElement("a"); again.className = "btn go"; again.href = "/";
      again.textContent = how === "vanished" && files.length ? "Share these files again" : "Share more files"; $("stop").parentNode.appendChild(again);
    }

    /* the People list + GmCat's mood */
    function overallMood() {
      var list = Object.keys(people).map(function (k) { return people[k]; });
      if (list.some(function (p) { return p.busy; })) { mood("share-img", "share-cat", "sweat", "wobble"); $("share-title").textContent = "Tiptoeing across…"; $("share-tag").textContent = "Try not to blink. Keep this page open."; return; }
      if (list.some(function (p) { return p.got > 0; })) { mood("share-img", "share-cat", "relieved"); $("share-title").textContent = "Made it. Nothing left behind."; $("share-tag").textContent = "Keep the page open if anyone still needs something, or add more files."; setTimeout(function () { if (/Made it/.test($("share-title").textContent)) mood("share-img", "share-cat", "thumbs"); }, 2500); return; }
      if (list.length && list.every(function (p) { return p.blocked; })) { mood("share-img", "share-cat", "eek"); $("share-title").textContent = "Eek."; $("share-tag").textContent = "Their network wouldn't let us sneak through."; return; }
      if (list.length) { mood("share-img", "share-cat", "peeking"); $("share-title").textContent = "Oh! Someone's at the other end."; $("share-tag").textContent = "Keep this page open."; return; }
      mood("share-img", "share-cat", "shy");
    }
    function personRow(pid) {
      var p = people[pid];
      if (!p.el) { $("nobody").hidden = true; p.el = document.createElement("li"); $("people").appendChild(p.el); }
      p.el.innerHTML = "<b>Person " + p.n + '</b><span class="st"></span>' + (p.busy ? '<div class="pbar"><i></i></div>' : "") + (p.blocked && !over ? '<button type="button" class="btn small-btn">Send through the relay instead</button>' : "");
      p.el.querySelector(".st").textContent = p.status;
      if (p.blocked && !over) p.el.querySelector("button").addEventListener("click", function () {
        if (mode !== "short") { toRelay(pid); return; }
        // Short link: our server already holds this link's key, so the relay asks for a little more trust. Say so first (v6).
        ask("Use the relay for this Short link?", "Their network blocks Direct. Through our relay the file stays locked, but with a Short link our server also holds the key while you share, so in theory we could open it. We never save or look at either. For zero trust in us, stop and make a new link with Direct or Encrypted relay instead.", "Use the relay").then(function (yes) { if (yes) toRelay(pid); });
      });
      if (p.busy) p.el.querySelector(".pbar i").style.width = Math.round(p.frac * 100) + "%";   // set in script: the page's CSP allows no inline style attributes
    }
    function setStatus(pid, status) { var p = people[pid]; if (!p) return; p.status = status; personRow(pid); overallMood(); }
    function signal(pid, data) { return api("POST", room + "/send", { token: token, to: pid, data: data }); }
    function gotLine(p) { return ((p.got ? "✓ Has " + plural(p.got, "file", "files") + "." : "") + (p.unread ? " Couldn't read " + p.unread + ": add it again." + (p.unreadTold === false ? " (Couldn't reach them to say so.)" : "") : "")).trim(); }

    function onSignal(d) {
      if (Date.now() - lastTouch > 30000) { lastTouch = Date.now(); Keep.touch(sess.sid); }   // "this tab is still here"
      (d.msgs || []).forEach(function (m) {
        if (m.type === "join") {
          var old = people[m.peer];
          if (old && old.pc) try { old.pc.close(); } catch (e) { /* ignore */ }
          if (!old) count += 1;
          people[m.peer] = { n: old ? old.n : count, el: old && old.el, n2: 0, epoch: m.epoch || 0, relay: m.via === "relay", got: old ? old.got : 0, queue: [], busy: false, frac: 0, status: "Connecting…" }; personRow(m.peer); overallMood();
          if (viaRelay(people[m.peer])) { sendList(m.peer); setStatus(m.peer, mode === "relay" ? "Connected through the relay. Looking at your files…" : "Connected through the encrypted relay (their network blocked Direct). Looking at your files…"); } else directOffer(m.peer);
          return;
        }
        var p = people[m.from]; if (!p || !m.data) return;
        var x = m.data;
        var tgt = (p.spare && x.cid && x.cid === p.spare.cid) ? p.spare : (p.pc ? p : null);   // v13: the spare's messages carry its id
        if (x.type === "answer" && tgt) { var tpc = tgt.pc; tpc.setRemoteDescription(x.sdp).then(function () { (tgt.ice || []).forEach(function (c) { tpc.addIceCandidate(c).catch(function () {}); }); tgt.ice = []; }).catch(function () {}); }
        else if (x.type === "ice" && tgt && x.c) { if (tgt.pc.remoteDescription) tgt.pc.addIceCandidate(x.c).catch(function () {}); else (tgt.ice = tgt.ice || []).push(x.c); }
        else if (x.type === "renew") spareTry(m.from);
        else if (x.type === "get" && viaRelay(p)) want(m.from, x.ids, x.from);
        else if (x.type === "got") gotOne(m.from);
        else if (x.type === "bye") { p.stopped = true; p.busy = false; setStatus(m.from, (gotLine(p) + " They left.").trim()); }
      });
      if (d.peers) Object.keys(people).forEach(function (pid) {
        var p = people[pid];
        if (d.peers.indexOf(pid) === -1 && !p.stopped) { p.stopped = true; p.busy = false; setStatus(pid, (gotLine(p) + " They left.").trim()); }
      });
    }
    function gotOne(pid) { var p = people[pid]; if (!p) return; p.got += 1; if (!p.queue.length && !p.sending) { p.busy = false; setStatus(pid, gotLine(p)); } stripDone("share-strip"); }

    /* each person asks for files (all, or one by one); they're sent one after another */
    function want(pid, ids, from) {
      var p = people[pid]; if (!p) return;
      if (from && typeof from === "object") { p.v12 = true; p.from = p.from || {}; }   // v12: they can resume a file where it stopped
      (ids || []).forEach(function (id) { if (from && from[id] > 0) p.from[id] = +from[id]; if (p.queue.indexOf(id) === -1) p.queue.push(id); });
      pump(pid);
    }
    function pump(pid) {
      var p = people[pid]; if (!p || p.sending || p.stopped) return;
      var id = p.queue.shift(); if (id == null) return;
      var f = fileById(id); if (!f) { pump(pid); return; }          // removed meanwhile: skip it
      p.sending = true; p.busy = true;
      var g = p.gen || 0, send = viaRelay(p) ? relaySendFile : directSendFile;
      var start = (p.from && p.from[id]) || 0; if (p.from) delete p.from[id];
      if (!(start > 0 && start <= f.file.size && p.v12)) start = 0;
      send(pid, f, start).then(function () { if ((p.gen || 0) !== g) return; p.sending = false; pump(pid); }).catch(function (e) {
        if ((p.gen || 0) !== g) return;                              // switched to the relay meanwhile: the receiver asks again (v7)
        p.sending = false; p.busy = false;
        if (p.relayBroken) { relayGaveUp(pid); return; }            // gave up on the relay: tell them, so they aren't left waiting (v7)
        if (e.unreadable && !p.stopped) {                            // v9: this browser can't read that file any more: say so, send the rest
          p.unread = f.file.name; setStatus(pid, e.message + " Telling them…");
          signal(pid, { type: "skip", id: f.id }).then(function () { p.unreadTold = true; if (!p.stopped && !p.busy) setStatus(pid, gotLine(p) || e.message + " They were told."); },   // v10: only once it went through
            function () { p.unreadTold = false; if (!p.stopped && !p.busy) setStatus(pid, gotLine(p)); });
          pump(pid); return;
        }
        if (e.conn && !p.relay && !p.stopped && !over) {             // v10: the browser refused to send: treat it like a dropped connection
          if (p.dropDirect) p.dropDirect();
          if (fallback) { toRelay(pid); return; }
          p.stopped = true; p.blocked = true; setStatus(pid, (gotLine(p) + " The direct connection failed.").trim()); return;
        }
        if (!p.stopped) setStatus(pid, e.status === 410 ? "They left." : e.message || "Something went wrong.");
      });
    }
    function relayGaveUp(pid) {
      var p = people[pid]; if (!p || p.toldFailed) return;
      p.toldFailed = true; p.stopped = true; p.busy = false; p.sending = false;
      signal(pid, { type: "failed" }).catch(function () {});
      setStatus(pid, (gotLine(p) + " The connection kept failing, so this transfer stopped. They can open the link again to retry.").trim());
    }
    /* v20: live upload speed + rough time left for each person (same 3 s average as the receiver). On Direct, bytes still
       waiting in this browser's send queue (up to 4 MB) don't count yet, so the numbers match what they're receiving. */
    function outBytes(p) { return Math.max(0, (p.sent || 0) - (!viaRelay(p) && p.dc && p.dc.readyState === "open" ? p.dc.bufferedAmount : 0)); }
    function sendRate(p) {
      var now = Date.now(), b = outBytes(p), s = p.spd || (p.spd = []); s.push([now, b]);
      while (s.length > 2 && now - s[1][0] >= 3000) s.shift();
      var dt = (now - s[0][0]) / 1000; return dt < 0.6 ? -1 : Math.max(0, (b - s[0][1]) / dt);
    }
    function progressLine(pid) {
      var p = people[pid], f = p && p.spdF; if (!f) return;
      var sp = sendRate(p), s = p.spd, t = sp > 0 && s.length > 1 && s[s.length - 1][0] - s[0][0] >= 2000 ? leftText((f.file.size - outBytes(p)) / sp) : "";
      setStatus(pid, "Tiptoeing across… " + f.file.name + " · " + Math.round(p.frac * 100) + "%" +
        (sp >= 0 ? " · " + speedText(sp).replace(" ", "\u00a0") + (t ? " · " + t.replace(/ /g, "\u00a0") : "") : ""));
    }
    function progress(pid, f, sent) {
      var p = people[pid]; if (!p) return;
      if (p.spdF !== f || sent < (p.sent || 0)) { p.spdF = f; p.spd = []; }   // a new file or a restart: fresh average
      p.sent = sent; p.frac = f.file.size ? sent / f.file.size : 1;
      if (!p.tick || Date.now() - p.tick > 250 || sent >= f.file.size) { p.tick = Date.now(); progressLine(pid); }
      strip("share-strip", p.frac, viaRelay(p));
    }
    // a stall: nothing moves, so progress() isn't called; refresh once a second so the speed drops toward 0 and the time hides
    setInterval(function () {
      Object.keys(people).forEach(function (pid) {
        var p = people[pid];
        if (p && p.spdF && p.busy && !p.stopped && (p.sent || 0) < p.spdF.file.size && /^Tiptoeing across/.test(p.status || "") && Date.now() - (p.tick || 0) > 900) { p.tick = Date.now(); progressLine(pid); }
      });
    }, 1000);

    /* ---- direct (and short link): one WebRTC connection per person ---- */
    /* spare (v13): a second connection opened while the first one (or the relay) keeps going: "make before break". If it
       opens, the file moves over to it and carries on where it stopped; if not, it's closed quietly and nothing changes.
       Every offer has a connection id (cid) so both pages can tell the current connection's messages from the spare's. */
    var cids = 0;
    function directOffer(pid, waitMs, spare) {
      var p = people[pid], pc = new RTCPeerConnection({ iceServers: ICE }), opened = false, discT = null, cid = ++cids;
      var dc = pc.createDataChannel("files", { ordered: true }); dc.binaryType = "arraybuffer"; dc.bufferedAmountLowThreshold = 1024 * 1024;
      if (spare) { p.spare = { pc: pc, cid: cid, ice: [] }; } else { p.pc = pc; p.dc = dc; p.cid = cid; p.ice = []; p.dropDirect = drop; }
      pc.onicecandidate = function (e) { if (e.candidate) signal(pid, { type: "ice", c: e.candidate.toJSON(), cid: cid }).catch(function () {}); };
      var timer = setTimeout(function () { if (dc.readyState !== "open") fail(); }, waitMs || (fallback ? FALLBACK_AFTER : CONNECT_TIMEOUT));
      function mine() { return spare && !opened ? p.spare && p.spare.pc === pc : p.pc === pc; }
      function fail() {
        if (spare && !opened) { clearTimeout(timer); drop(); if (p.spare && p.spare.pc === pc) p.spare = null; return; }   // quietly: the current route keeps going
        if (p.stopped || p.relay || people[pid] !== p || !mine()) return; clearTimeout(timer);
        if (fallback) { toRelay(pid); return; }
        p.stopped = true; p.blocked = true; drop(); setStatus(pid, "Couldn't sneak through their network.");
      }
      function drop() { clearTimeout(discT); dc.onclose = null; dc.onopen = null; pc.onconnectionstatechange = null; try { pc.close(); } catch (e) { /* ignore */ } }
      /* v12: a connection that worked and then dropped (a phone switching between mobile data and Wi-Fi, say) gets a fresh
         direct connection by itself; the receiver then asks to carry on where the file stopped. Only if that fails too does
         the old path run (the relay, or "Send through the relay instead"). */
      function lost() {
        if (p.stopped || p.relay || people[pid] !== p || over || p.pc !== pc) return;
        clearTimeout(timer); drop();
        if ((p.reconnects || 0) < RECONNECTS) {
          p.reconnects = (p.reconnects || 0) + 1; p.gen = (p.gen || 0) + 1; p.sending = false; p.busy = false; p.queue = []; p.frac = 0;
          setStatus(pid, (gotLine(p) + " Their connection dropped (maybe their network changed). Reconnecting…").trim());
          directOffer(pid, RECONNECT_WAIT); return;
        }
        if (fallback && !over) { toRelay(pid); return; }              // dropped partway: carry on over the relay (v7)
        p.stopped = true; p.busy = false; p.blocked = !over; setStatus(pid, (gotLine(p) + " The direct connection dropped.").trim());
      }
      pc.onconnectionstatechange = function () {
        var st = pc.connectionState;
        if (st === "connected") { clearTimeout(discT); discT = null; }
        else if (st === "failed") { if (opened) lost(); else fail(); }
        else if (st === "disconnected" && opened && !discT) discT = setTimeout(function () { discT = null; if (pc.connectionState !== "connected") lost(); }, 7000);
      };
      dc.onopen = function () {
        clearTimeout(timer);
        if (spare) {                                                  // v13: the spare works: move over to it
          if (!(p.spare && p.spare.pc === pc) || p.stopped || over || people[pid] !== p) { drop(); return; }
          p.spare = null;
          if (p.relay) { p.relay = false; p.fellBack = false; p.chain = null; p.relayBroken = null; p.rs = (p.rs || 0) + 1; }   // n2 keeps counting (v14)
          else if (p.dropDirect) p.dropDirect();
          p.pc = pc; p.dc = dc; p.cid = cid; p.dropDirect = drop; p.ice = [];
          p.gen = (p.gen || 0) + 1; p.sending = false; p.busy = false; p.queue = []; p.frac = 0; p.blocked = false;
          opened = true; setStatus(pid, (gotLine(p) + " Found a faster route. Carrying on…").trim()); sendList(pid); return;
        }
        opened = true; setStatus(pid, "Connected. Looking at your files…"); sendList(pid);
      };
      dc.onmessage = function (e) {
        if (typeof e.data !== "string" || p.dc !== dc) return;
        var m; try { m = JSON.parse(e.data); } catch (x) { return; }
        if (m.type === "get") want(pid, m.ids, m.from); else if (m.type === "got") gotOne(pid); else if (m.type === "renew") spareTry(pid);
      };
      dc.onclose = function () {
        if (spare && !opened) { fail(); return; }
        if (p.stopped || p.relay || people[pid] !== p) return;
        if (opened) { lost(); return; }
        clearTimeout(timer); drop();
        if (fallback && !over) { toRelay(pid); return; }
        p.stopped = true; p.busy = false; p.blocked = !over; setStatus(pid, (gotLine(p) + " The direct connection dropped.").trim());
      };
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () { return signal(pid, { type: "offer", sdp: pc.localDescription.toJSON(), cid: cid, spare: !!spare }); }).catch(fail);
    }
    /* v13: the receiver's network changed, or files are coming slowly: look for a faster route without stopping. Never for
       people the sender deliberately sends through the Encrypted relay (that's a privacy choice), only when the relay was
       a fallback or the route is already direct. */
    function spareTry(pid) {
      var p = people[pid];
      if (!p || p.stopped || over || mode === "relay" || !p.v12 || p.spare || !(p.busy || p.sending)) return;
      if (p.relay && !p.fellBack) return;
      if ((p.spares = (p.spares || 0) + 1) > 20) return;
      directOffer(pid, SPARE_WAIT, true);
    }
    /* Direct couldn't get through for this person: carry on with the same link through the encrypted relay, just for them (v4) */
    function toRelay(pid) {
      var p = people[pid]; if (!p || p.relay || over) return;
      if (p.dropDirect) p.dropDirect();
      p.relay = true; p.fellBack = true; p.stopped = false; p.blocked = false; p.chain = null; p.relayBroken = null; p.rs = (p.rs || 0) + 1; p.dc = null; p.pc = null;
      /* v14: relay piece numbers keep counting up for this person instead of restarting at 0. Pieces left on our server
         from an earlier relay stretch (before a move to Direct) then have lower numbers: asking for the new start clears
         them, so they can never be handed over in place of a new piece or keep the relay's waiting room full. */
      p.gen = (p.gen || 0) + 1; p.sending = false; p.busy = false; p.queue = []; p.frac = 0;   // a half-sent file restarts over the relay (v7)
      setStatus(pid, "Their network blocked Direct, so switching them to the encrypted relay…");
      signal(pid, { type: "relay", n: p.n2 || 0 }).then(function () {
        sendList(pid); setStatus(pid, "Connected through the encrypted relay (their network blocked Direct). Looking at your files…");
      }).catch(function (e) { if (people[pid] === p) { p.stopped = true; setStatus(pid, e.status === 410 ? "They left." : "Couldn't switch them to the relay. They can open the link again."); } });
    }
    function piece(p, f, off, buf) { return p.v12 ? seal(key, T_DATA2, cat2(off8(f.id, off), buf)) : seal(key, T_DATA, cat2(u32(f.id), buf)); }
    function directSendFile(pid, f, start) {
      var p = people[pid], dc = p.dc, off = start || 0, idb = u32(f.id); if (off) progress(pid, f, off);   // v12: resumed partway
      return new Promise(function (resolve, reject) {
        (function next() {
          if (p.stopped || dc.readyState !== "open") { reject(new Error("The connection closed.")); return; }
          if (dc.bufferedAmount > 4 * 1024 * 1024) { dc.onbufferedamountlow = function () { dc.onbufferedamountlow = null; next(); }; return; }
          // v10: a send the browser refuses ends this file as a connection problem (never hangs, never blamed on the file)
          function sendOrFail(b) { try { dc.send(b); return true; } catch (x) { var e = new Error("The connection closed."); e.conn = true; reject(e); return false; } }
          if (off >= f.file.size) { seal(key, T_DONE, idb).then(function (b) { if (sendOrFail(b)) resolve(); }, reject); return; }
          var end = Math.min(f.file.size, off + DC_CHUNK);
          f.file.slice(off, end).arrayBuffer()
            .catch(function () { var e = new Error("Couldn't read " + f.file.name + ". Try adding it again."); e.unreadable = true; throw e; })
            .then(function (buf) { return piece(p, f, off, buf); }).then(function (b) {
              if (dc.readyState !== "open") { reject(new Error("The connection closed.")); return; }
              if (!sendOrFail(b)) return;
              off = end; progress(pid, f, off); next();
            }).catch(function (e) { if (e && e.unreadable) { reject(e); return; } var c = new Error("The connection closed."); c.conn = true; reject(c); });
        })();
      });
    }

    /* ---- relay: every piece for a person goes in order (n = 0, 1, 2…): lists, file pieces, "done" marks ---- */
    function relayPut(pid, body) {
      var p = people[pid]; if (!p) return Promise.reject(new Error("gone"));
      // v6: a piece that fails on the way (dropped connection, busy server) is sent again with the SAME number, so the
      // receiver never waits for a number that was skipped. If it still can't get through, this person's relay stops.
      var rs = p.rs || 0;                                            // v14: this relay stretch; a piece from an older one stops quietly
      function moved() { var e = new Error("moved"); e.moved = true; return e; }
      p.chain = (p.chain || Promise.resolve()).catch(function () {}).then(function () {
        if ((p.rs || 0) !== rs) throw moved();
        if (p.relayBroken) throw p.relayBroken;
        var n = p.n2++; return put(n, 0).catch(function (e) { if (!e.moved && (p.rs || 0) === rs) p.relayBroken = e; throw e; });
      });
      return p.chain;
      var busySince = 0;
      function retry(n, tries, e) {
        if (tries >= 8 || p.stopped) throw e;
        return wait(Math.min(8000, 500 * Math.pow(2, tries))).then(function () { return put(n, tries + 1); });
      }
      function busy(n, tries, d, e) {                                // v7: wait as long as the server says, for up to 5 minutes
        if (!busySince) busySince = Date.now();
        if (p.stopped || Date.now() - busySince > 5 * 60000) throw e;
        return wait(Math.max(1, Math.min(60, +d.retry || 5)) * 1000 + Math.random() * 500).then(function () { return put(n, tries); });
      }
      function put(n, tries) {
        if ((p.rs || 0) !== rs) return Promise.reject(moved());        // moved to Direct or a new relay stretch meanwhile
        return fetch("/api/" + room + "/relay/" + pid + "/" + n, { method: "POST", headers: { "X-Scaredy-Token": token, "X-Scaredy-Epoch": String(p.epoch || 0), "Content-Type": "application/octet-stream" }, body: body })
          .then(function (r) {
            if (r.ok) { busySince = 0; return; }
            return r.json().catch(function () { return {}; }).then(function (d) {
              if (r.status === 429 && d.code === "window") return wait(250).then(function () { return put(n, tries); });   // their window is full: not an error
              var e = new Error(d.error || "Relay error"); e.status = r.status;
              if (r.status === 429 && d.code === "slow") return busy(n, tries, d, e);   // busy: wait as long as the server says
              if (r.status === 429 || r.status >= 500) return retry(n, tries, e);   // restarting or similar: same piece again
              throw e;
            });
          }, function () { return retry(n, tries, new Error("The connection dropped while sending. They can open the link again.")); });
      }
    }
    function relaySendFile(pid, f, start) {
      var off = start || 0, idb = u32(f.id), p = people[pid], g = p.gen || 0; if (off) progress(pid, f, off);
      function next() {
        if (people[pid].stopped) return Promise.reject(new Error("They left."));
        if ((p.gen || 0) !== g) return Promise.reject(new Error("moved"));    // v13: moved to a faster route meanwhile
        if (off >= f.file.size) return seal(key, T_DONE, idb).then(function (b) { return relayPut(pid, b); });
        var end = Math.min(f.file.size, off + RELAY_CHUNK);
        return f.file.slice(off, end).arrayBuffer().catch(function () { var e = new Error("Couldn't read " + f.file.name + ". Try adding it again."); e.unreadable = true; throw e; })
          .then(function (buf) { return piece(p, f, off, buf); })
          .then(function (b) { return relayPut(pid, b); }).then(function () { off = end; progress(pid, f, off); return next(); });
      }
      return next();
    }
  }

  /* =====================================================================  RECEIVER  */
  function receiver(room, keyB64) {
    Keep.sweep(null); setInterval(function () { Keep.sweep(null); }, 5 * 60000);     // copies a closed sender tab left in this browser (v5)
    $("send").hidden = true; $("recv").hidden = false; $("why").hidden = true; $("compare").hidden = true;
    var key = null, me = null, token = null, mode = null, poll = null, pc = null, dc = null, ended = false, pendingIce = [], lastGot = 0, stallTimer = null;
    var list = [], items = {}, current = null, wanted = [], saved = 0;   // items[id] = {meta, parts, got, state, url}
    var epoch = 0, relayGen = 0, resumeIds = [], everOpen = false, canFallback = false, agentSender = false;      // v3: the sender's page can reload and come back
    var pipe = null, pipeWorks = false;                               // v11: big files stream into a download (Pipe)
    /* v13: ask the sender to look for a faster route (a spare connection) when this device's network changes, or while
       files come slowly. The current transfer keeps going meanwhile; the sender decides if a spare is allowed. */
    var spare = null, lastRenew = 0, slowAsks = 0, rx = 0, rxMark = 0, SLOW = 1.5 * 1024 * 1024;
    function renew(slow) {
      if (ended || !(wanted.length || resumeIds.length) || Date.now() - lastRenew < 8000) return;
      lastRenew = Date.now(); if (slow) slowAsks += 1;
      api("POST", room + "/send", { token: token, to: "sender", data: { type: "renew" } }).catch(function () {});
    }
    function netChanged() { setTimeout(function () { renew(false); }, 2000); }
    if (navigator.connection && navigator.connection.addEventListener) navigator.connection.addEventListener("change", netChanged);
    window.addEventListener("online", netChanged);
    setInterval(function () {                                         // every 20 s: slow? (at most 6 asks, a minute apart)
      var rate = (rx - rxMark) / 20; rxMark = rx;
      if (current != null && rate < SLOW && slowAsks < 6 && Date.now() - lastRenew > 60000) renew(true);
    }, 20000);
    Pipe.init().then(function (r) { pipe = r; });
    var PIPE_WAIT = 10000, PIPE_HOLD = 256 * 1024 * 1024;
    function drop(it) { if (it.sink) { it.sink.abort(); it.sink = null; } it.parts = []; it.got = 0; it.resume = false; it.bad = false; }
    function begin(it) {                                              // first piece of a file
      drop(it); it.piped = false;
      if (pipe && it.meta.size >= Pipe.MIN) {
        var sk = it.sink = Pipe.sink(it.meta, function (s) { onPipe(it, s); }); it.since = Date.now();
        setTimeout(function () { if (it.sink === sk && it.state === "receiving") waitingPipe(it); }, PIPE_WAIT + 200);   // v14: check even if no piece comes
      }
    }
    function toMemory(it) { it.parts = it.sink.take(); it.sink = null; }   // the download never started: what's waiting is the whole file so far
    /* v12: keep the screen on while files come across (switching apps or locking the phone pauses the page) */
    var wake = null, hiddenAt = 0;
    function busyNow() { return !ended && (wanted.length > 0 || resumeIds.length > 0); }
    function awake(on) {
      if (on && !wake && navigator.wakeLock && document.visibilityState === "visible") {
        wake = "asking";
        navigator.wakeLock.request("screen").then(function (l) { if (!busyNow()) { l.release().catch(function () {}); wake = null; return; } wake = l; l.addEventListener("release", function () { if (wake === l) wake = null; }); }, function () { wake = null; });
      } else if (!on && wake && wake !== "asking") { var l = wake; wake = null; l.release().catch(function () {}); }
    }
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (busyNow()) { awake(true); if (hiddenAt && Date.now() - hiddenAt > 4000) hint("Welcome back. Your phone may have paused this while you were away; it carries on where it stopped."); }
      hiddenAt = 0;
    });
    setInterval(function () { awake(busyNow()); }, 3000);
    function onPipe(it, s) {
      if (s === "started") { pipeWorks = true; if (/download|Allow/.test($("r-hint").textContent)) hint(""); return; }
      if (it.state !== "receiving" && it.state !== "queued") return;    // "cancel": stopped in the browser's downloads list
      it.sink = null; drop(it); it.state = "new"; var id = it.meta.id;
      wanted = wanted.filter(function (x) { return x !== id; }); if (current === id) current = null;
      $("r-pct").textContent = ""; drawList(false);
      hint(it.meta.name + " was cancelled in your downloads. Tap Receive to get it again.");
    }
    function waitingPipe(it) {                                        // the browser hasn't started the download yet
      if (!it.sink || it.sink.started()) return;
      var t = Date.now() - it.since;
      if (!pipeWorks && t > PIPE_WAIT) {                              // never started in this browser: keep it in memory the old way
        toMemory(it); pipe = null; return;
      }
      if (t > PIPE_WAIT) hint("Waiting for your browser to start the download. If it asks about downloading several files, tap Allow.");
      if (it.sink.held() > PIPE_HOLD) {                               // stop before the phone's memory fills up
        var id = it.meta.id; drop(it); it.state = "new"; current = null; wanted = wanted.filter(function (x) { return x !== id; });
        $("r-pct").textContent = ""; drawList(false);
        hint("Your browser didn't start the download, so " + it.meta.name + " stopped before it could fill your memory. Allow downloads for this site, then tap Receive.");
      }
    }
    function status(t) { $("r-status").textContent = t; }
    function hint(t) { $("r-hint").textContent = t || ""; $("r-hint").hidden = !t; }
    function stopAll() { if (poll) poll.stop(); if (pc) try { pc.close(); } catch (e) { /* ignore */ } clearInterval(stallTimer); }
    function gone() {
      if (ended) return; ended = true; stopAll(); hint("");
      Object.keys(items).forEach(function (k) { if (items[k].sink) drop(items[k]); });
      if (spare) { try { spare.pc.close(); } catch (x) { /* ignore */ } spare = null; }
      var mid = current != null || resumeIds.length > 0;
      mood("recv-img", "recv-cat", saved ? "thumbs" : "sad");
      $("r-go").hidden = true; drawList(true);
      if (mid) { $("recv-title").textContent = "The other page went dark."; status("The sender closed the page or went offline before it finished." + (saved ? " The files you already saved are safe." : "") + " Open the link again if they're back, or ask for a new one."); }
      else if (saved) { $("recv-title").textContent = "The sender has stopped sharing."; status("Your saved files are safe on your device. Nothing was left behind."); }
      else { $("r-file").hidden = true; $("recv-title").textContent = "This link is already a ghost."; status("The sender closed the page, so this link has vanished. Ask them for a new one."); }
    }
    function send(obj) {
      if (mode !== "relay" && dc && dc.readyState === "open") dc.send(JSON.stringify(obj));
      else api("POST", room + "/send", { token: token, to: "sender", data: obj }).catch(function () {});
    }
    /* v18: live download speed under the file name (average over the last ~3 s; stalls show as 0 within a second or two) */
    var spd = [];
    function speedNow() {
      var now = Date.now(); spd.push([now, rx]); while (spd.length > 2 && now - spd[1][0] >= 3000) spd.shift();
      var dt = (now - spd[0][0]) / 1000; return dt < 0.6 ? -1 : (rx - spd[0][1]) / dt;
    }
    setInterval(function () { var it = current != null && items[current]; if (it && it.state === "receiving" && Date.now() - lastGot > 900) drawList(false); }, 1000);
    function drawList(frozen) {
      var ul = $("r-list"); ul.innerHTML = "";
      var sp = list.some(function (m) { return items[m.id] && items[m.id].state === "receiving"; }) ? speedNow() : (spd = [], -1);
      list.forEach(function (m) {
        var it = items[m.id] || (items[m.id] = { meta: m, parts: [], got: 0, state: "new" });
        it.meta = m;
        var li = document.createElement("li");
        li.innerHTML = '<span class="ico"></span><span class="fn"><b></b><small></small></span><span class="act"></span>';
        li.querySelector(".ico").textContent = icon(m.name); li.querySelector("b").textContent = m.name;
        li.querySelector("small").textContent = size(m.size) + (it.state === "receiving" ? " · " + Math.round(it.got / Math.max(1, m.size) * 100) + "%" + (sp >= 0 ? " · " + speedText(sp).replace(" ", "\u00a0") + (sp > 0 && spd.length > 1 && spd[spd.length - 1][0] - spd[0][0] >= 2000 ? (function (t) { return t ? " · " + t.replace(/ /g, "\u00a0") : ""; })(leftText((m.size - it.got) / sp)) : "") : "") : it.state === "queued" ? " · waiting" : it.state === "done" ? (it.piped ? " · saved to downloads" : " · saved") : "") + (it.skipped && it.state === "new" ? " · the sender's page couldn't read it" : "");
        var act = li.querySelector(".act");
        if (it.state === "done" && it.piped) act.textContent = "✓";
        else if (it.state === "done") { var a = document.createElement("a"); a.className = "btn small-btn"; a.href = it.url; a.download = m.name; a.textContent = "Save again"; act.appendChild(a); }
        else if (it.state === "new" && !frozen) { var b = document.createElement("button"); b.type = "button"; b.className = "btn small-btn"; b.textContent = "Receive"; b.addEventListener("click", function () { ask1([m.id]); }); act.appendChild(b); }
        else if (it.state === "receiving") act.textContent = "⏳";
        else if (it.state === "queued") act.textContent = "…";
        ul.appendChild(li);
      });
      Object.keys(items).forEach(function (k) {                       // saved files the sender later removed stay listed
        var id = +k; if (list.some(function (m) { return m.id === id; }) || items[id].state !== "done") return;
        var it = items[id], li = document.createElement("li");
        li.innerHTML = '<span class="ico"></span><span class="fn"><b></b><small>saved</small></span><span class="act"><a class="btn small-btn">Save again</a></span>';
        li.querySelector(".ico").textContent = icon(it.meta.name); li.querySelector("b").textContent = it.meta.name;
        var a = li.querySelector("a");
        if (it.piped) { li.querySelector("small").textContent = "saved to downloads"; a.parentNode.textContent = "✓"; } else { a.href = it.url; a.download = it.meta.name; }
        ul.appendChild(li);
      });
      var fresh = list.filter(function (m) { return items[m.id].state === "new"; });
      $("r-go").hidden = frozen || fresh.length < 1; $("r-go").textContent = fresh.length === 1 ? "Receive file" : "Receive all (" + fresh.length + ")";
      $("r-multi").hidden = list.length < 2;
      if (!list.length && !frozen && !saved) status("The sender's list is empty right now. Keep this page open; it updates by itself.");
    }
    /* the sender's page went away (refresh?): half-received files start again when it's back */
    function resetPartial() {
      Object.keys(items).forEach(function (k) { var it = items[k]; if (it.state === "receiving" || it.state === "queued") { it.state = "new"; if (it.got > 0 && !it.bad) it.resume = true; else drop(it); if (resumeIds.indexOf(+k) === -1) resumeIds.push(+k); } });
      wanted = []; current = null; $("r-pct").textContent = ""; if (list.length) drawList(false);
    }
    function senderAway() {
      resetPartial(); mood("recv-img", "recv-cat", "peeking");
      hint("The connection dropped for a moment (a network change can do this). Reconnecting… files carry on where they stopped.");
    }
    function senderBack(e) {
      resetPartial();
      if (pc) { var old = pc; pc = null; dc = null; try { old.close(); } catch (x) { /* ignore */ } }
      epoch = e || 0;                                                 // always: a later switch to the relay needs it too (v8)
      if (mode === "relay") { relayGen += 1; relayGet(0, relayGen); }
      hint(resumeIds.length ? "The sender's page reloaded. Picking up where you left off…" : "The sender's page reloaded. Reconnecting…");
    }
    function onList(obj) {
      var before = list.length, first = !$("r-file").getAttribute("data-seen");
      list = obj.files || [];
      if (resumeIds.length) {                                            // carry on with what was being received
        var again = resumeIds.filter(function (id) { return list.some(function (m) { return m.id === id; }); }); resumeIds = [];
        if (again.length) setTimeout(function () { ask1(again); }, 0);
        if (!again.length) hint("");
      } else if (/reloaded/.test($("r-hint").textContent)) hint("");
      Object.keys(items).forEach(function (k) { var id = +k; if (!list.some(function (m) { return m.id === id; }) && items[id].state === "queued") { items[id].state = "gone"; wanted = wanted.filter(function (x) { return x !== id; }); } });
      if (!first && list.length !== before) hint(list.length > before ? "The sender added a file." : "The sender changed the list.");
      $("r-file").hidden = false; $("r-file").setAttribute("data-seen", "1");
      if (current == null && !saved && !wanted.length) { mood("recv-img", "recv-cat", "shy"); $("recv-title").textContent = list.length === 1 ? "Your file is ready." : "Your files are ready."; status(list.length ? "Oh! Here " + (list.length === 1 ? "it is" : "they are") + ". Keep this page open while they come across." : ""); }
      drawList(false);
    }
    function ask1(ids) {
      ids = ids.filter(function (id) { return items[id] && items[id].state === "new"; }); if (!ids.length) return;
      var from = {};                                                 // v12: carry on where each file stopped (0 = from the start)
      ids.forEach(function (id) { var it = items[id]; it.state = "queued"; wanted.push(id); from[id] = it.resume ? it.got : 0; });
      send({ type: "get", ids: ids, from: from });
      mood("recv-img", "recv-cat", "sweat", "wobble"); $("recv-title").textContent = "Tiptoeing across…"; status("Receiving. Stay on this page until it's done: switching apps or locking the phone pauses it."); awake(true);
      if (!stallTimer) watchStall(); lastGot = Date.now(); drawList(false);
    }
    $("r-go").addEventListener("click", function () { ask1(list.map(function (m) { return m.id; })); });
    function handleFrame(f) {
      if (ended) return;                                               // v9: late pieces after a stop are ignored
      if (f.type === T_LIST) { onList(JSON.parse(dec.decode(f.data))); return; }
      var id = readU32(f.data), it = items[id]; if (!it) return;
      if (f.type === T_DATA2) {                                       // v12: pieces carry their place in the file
        if (it.state !== "queued" && it.state !== "receiving") return;
        var v = new DataView(f.data.buffer, f.data.byteOffset + 4, 8), at = v.getUint32(0) * 4294967296 + v.getUint32(4);
        if (it.state === "queued") {
          if (at === 0) begin(it);                                      // from the start
          else if (!(it.resume && at === it.got)) { it.bad = true; return; }   // not where we stopped: never write it
          it.resume = false; it.state = "receiving";
        } else if (at !== it.got) { it.bad = true; return; }
        f = { type: T_DATA, data: f.data.subarray(8) };                 // [id][bytes], handled like an old-style piece below
        f.data.set(u32(id), 0);
      }
      if (f.type === T_DATA) {
        if (it.state !== "queued" && it.state !== "receiving") return;   // v9: leftovers of a file that was stopped
        if (it.state === "queued") begin(it);
        current = id; it.state = "receiving"; it.got += f.data.byteLength - 4; rx += f.data.byteLength - 4; lastGot = Date.now();
        if (!/download|Allow/.test($("r-hint").textContent)) hint("");
        if (it.sink) { it.sink.write(f.data.subarray(4)); waitingPipe(it); if (it.state !== "receiving") return; }
        else it.parts.push(f.data.slice(4));
        $("r-pct").textContent = "Tiptoeing across… " + it.meta.name + " · " + Math.round(it.got / Math.max(1, it.meta.size) * 100) + "% (" + size(it.got) + " of " + size(it.meta.size) + ")";
        strip("recv-strip", it.got / Math.max(1, it.meta.size), mode === "relay");
        if (!it.tick || Date.now() - it.tick > 300) { it.tick = Date.now(); drawList(false); }
        return;
      }
      if (f.type === T_DONE) {
        if (it.state !== "receiving" && it.state !== "queued") return;
        if (it.got !== it.meta.size || it.bad) {                        // v9: never save a short or empty file as a success
          it.state = "new"; drop(it); current = null; wanted = wanted.filter(function (x) { return x !== id; });
          $("r-pct").textContent = ""; drawList(false); mood("recv-img", "recv-cat", "sad");
          hint(it.meta.name + " arrived incomplete, so it wasn't saved. Tap Receive to try again.");
          if (!wanted.length) { $("recv-title").textContent = "That one didn't arrive whole."; status("Nothing incomplete was saved. Tap Receive to try again."); }
          return;
        }
        if (it.sink && !it.sink.started()) toMemory(it);                  // v14: never "Phew" for a download the browser never started: save it the old way
        if (it.sink) { it.sink.end(); it.sink = null; it.piped = true; it.state = "done"; current = null; saved += 1; }   // v11: it's already in the downloads
        else {
          var blob = new Blob(it.parts, { type: it.meta.type || "application/octet-stream" }); it.parts = [];
          it.url = URL.createObjectURL(blob); it.state = "done"; current = null; saved += 1;
          var a = document.createElement("a"); a.href = it.url; a.download = it.meta.name; document.body.appendChild(a); a.click(); a.remove();
        }
        send({ type: "got", id: id }); stripDone("recv-strip");
        wanted = wanted.filter(function (x) { return x !== id; });
        drawList(false);
        if (!wanted.length) {
          awake(false); $("r-pct").textContent = ""; mood("recv-img", "recv-cat", "relieved"); $("recv-title").textContent = "Phew. You've got " + (saved === 1 ? "it" : "them") + ".";
          status("✓ Made it. Nothing left behind. Check your downloads." + (list.some(function (m) { return items[m.id] && items[m.id].state === "new"; }) ? " There's more you can receive below." : ""));
          setTimeout(function () { if (!wanted.length && !ended) mood("recv-img", "recv-cat", "thumbs"); }, 2500);
        }
      }
    }
    window.addEventListener("pagehide", function () {
      Object.keys(items).forEach(function (k) { if (items[k].sink) drop(items[k]); });
      if (token && !ended) fetch("/api/" + room + "/send", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: token, to: "sender", data: { type: "bye" } }) }).catch(function () {});
    });
    function watchStall() {
      stallTimer = setInterval(function () { if (!ended && wanted.length && Date.now() - lastGot > STALL) hint("Waiting for the sender's page… If they're on a phone, it may have paused. Ask them to come back to the Scaredy GmCat page."); }, 3000);
    }
    function badKey() { ended = true; stopAll(); mood("recv-img", "recv-cat", "eek"); $("recv-title").textContent = "That key doesn't fit."; status("This link's key doesn't match. Check you copied the whole link, including the part after the #."); $("r-file").hidden = true; }

    api("POST", room + "/join", {}).then(function (d) {
      me = d.peer; token = d.token; mode = d.mode; canFallback = !!d.fallback; agentSender = !!d.agent_sender;
      var k = keyB64 || d.key; if (!k) throw Object.assign(new Error("This link is missing its key."), { code: "nokey" });
      return importKey(unb64u(k));
    }).then(function (k) {
      key = k;
      status(mode === "relay" ? "Taking the encrypted shortcut to the sender…" : "Tiptoeing over to the sender's browser…");
      poll = poller(room, token, onSignal, gone);
      if (mode === "relay") relayGet(0, relayGen);
      else setTimeout(blockedMsg, CONNECT_TIMEOUT + (canFallback ? 15000 : 0));
    }).catch(function (e) { if (e.code === "gone" || e.status === 404) gone(); else if (e.code === "nokey") badKey(); else status(e.message); });

    /* Direct didn't connect: keep listening, because the sender's page can switch us to the relay without a new link (v4) */
    function blockedMsg() {
      if (!$("r-file").hidden || ended || mode === "relay" || (dc && dc.readyState === "open")) return;
      mood("recv-img", "recv-cat", "eek"); $("recv-title").textContent = "Eek.";
      if (agentSender) { status("Couldn't sneak through. This link comes from an AI assistant or app, which can only send Direct, and your network or theirs blocks direct connections. Ask them to send it another way, or try another network."); return; }   // agents: Direct only (2026-12-03)
      status(canFallback ? "Direct is blocked here. Switching to the encrypted relay…" : "Couldn't sneak through. Your network or the sender's blocks direct connections. Ask the sender to tap \u201cSend through the relay instead\u201d next to you on their page. Keep this page open.");
    }
    function toRelay(start) {
      if (mode === "relay" || ended) return;
      mode = "relay";
      if (pc) { var old = pc; pc = null; dc = null; try { old.close(); } catch (x) { /* ignore */ } }
      resetPartial();                                                 // a half-received file starts again over the relay (v7)
      if ($("r-file").hidden) { mood("recv-img", "recv-cat", "ghost"); $("recv-title").textContent = "Taking the encrypted shortcut."; }
      status("Direct was blocked, so this comes through the encrypted relay instead. Still locked, never stored.");
      if (resumeIds.length) hint("The connection changed partway. The file in progress carries on where it stopped.");
      relayGen += 1; relayGet(start > 0 && start % 1 === 0 ? start : 0, relayGen);   // v14: where this relay stretch starts
    }
    function fileSkipped(id) {                                         // v9: the sender's browser couldn't read this file
      var it = items[id]; if (!it || it.state === "done" || ended) return;
      it.state = "new"; it.skipped = true; drop(it); wanted = wanted.filter(function (x) { return x !== id; }); if (current === id) current = null;
      $("r-pct").textContent = ""; drawList(false);
      hint("The sender's page couldn't read " + it.meta.name + ". Ask them to add it again." + (wanted.length ? " The other files are still coming." : ""));
      if (!wanted.length) {
        mood("recv-img", "recv-cat", saved ? "thumbs" : "sad");
        $("recv-title").textContent = saved ? "Phew. The rest made it." : "That file couldn't be sent.";
        status(saved ? "✓ The other files made it. Check your downloads." : "Nothing came across. Ask the sender to add the file again.");
      }
    }
    function senderGaveUp() {
      if (ended) return; ended = true; stopAll(); hint("");
      Object.keys(items).forEach(function (k) { var it = items[k]; if (it.state !== "done") { it.state = "new"; drop(it); } });
      wanted = []; current = null; $("r-pct").textContent = ""; drawList(true);
      mood("recv-img", "recv-cat", "sad"); $("recv-title").textContent = "The transfer stopped.";
      status("The connection kept failing, so the sender's page stopped sending." + (saved ? " The files you already saved are safe." : "") + " Open the link again to retry.");
    }
    function onSignal(d) {
      (d.msgs || []).forEach(function (m) {
        var x = m.data || {};
        if (x.type === "relay") toRelay(x.n);
        else if (x.type === "failed") senderGaveUp();
        else if (x.type === "skip") fileSkipped(+x.id);
        else if (x.type === "again") senderBack(x.epoch);
        else if (x.type === "offer" && x.spare && (pc || mode === "relay")) spareAnswer(x.sdp, x.cid);   // v13: keep the current route meanwhile
        else if (x.type === "offer") answer(x.sdp, x.cid);
        else if (x.type === "ice" && x.c && spare && x.cid && x.cid === spare.cid) { if (spare.pc.remoteDescription) spare.pc.addIceCandidate(x.c).catch(function () {}); else spare.ice.push(x.c); }
        else if (x.type === "ice" && x.c) { if (pc && pc.remoteDescription) pc.addIceCandidate(x.c).catch(function () {}); else pendingIce.push(x.c); }
      });
    }
    function attach(owner, ch) {                                       // the data channel of the current connection
      dc = ch; dc.binaryType = "arraybuffer";
      var chain = Promise.resolve();
      ch.onopen = function () { everOpen = true; };
      if (ch.readyState === "open") everOpen = true;
      ch.onmessage = function (ev) { if (typeof ev.data === "string" || dc !== ch) return; var buf = ev.data; chain = chain.then(function () { return unseal(key, buf); }).then(function (f) { if (dc === ch) handleFrame(f); }).catch(badKey); };
      ch.onclose = function () { if (!ended && dc === ch) { dc = null; senderAway(); } };   // gone() comes from the poll if it never returns
    }
    /* v13: a spare connection offered while files keep coming the current way; when it opens, move over and carry on */
    function spareAnswer(sdp, cid) {
      if (spare) try { spare.pc.close(); } catch (x) { /* ignore */ }
      var s = spare = { cid: cid, pc: new RTCPeerConnection({ iceServers: ICE }), ice: [] }, sp = s.pc;
      sp.onicecandidate = function (e) { if (e.candidate) api("POST", room + "/send", { token: token, to: "sender", data: { type: "ice", c: e.candidate.toJSON(), cid: cid } }).catch(function () {}); };
      sp.ondatachannel = function (e) {
        if (spare !== s || ended) { try { sp.close(); } catch (x) { /* ignore */ } return; }
        spare = null;
        var old = pc; dc = null; pc = sp;
        if (old) try { old.close(); } catch (x) { /* ignore */ }
        if (mode === "relay") { mode = "direct"; relayGen += 1; }          // off the relay: its loop stops
        sp.onconnectionstatechange = null;
        resetPartial(); hint("Found a faster connection. Carrying on where it stopped…");
        attach(sp, e.channel);
      };
      setTimeout(function () { if (spare === s) { spare = null; try { sp.close(); } catch (x) { /* ignore */ } } }, 25000);
      sp.setRemoteDescription(sdp).then(function () { s.ice.forEach(function (c) { sp.addIceCandidate(c).catch(function () {}); }); s.ice = []; return sp.createAnswer(); })
        .then(function (a) { return sp.setLocalDescription(a); })
        .then(function () { return api("POST", room + "/send", { token: token, to: "sender", data: { type: "answer", sdp: sp.localDescription.toJSON(), cid: cid } }); })
        .catch(function () { if (spare === s) { spare = null; try { sp.close(); } catch (x) { /* ignore */ } } });
    }
    function answer(sdp, cid) {
      if (pc) { var stale = pc; pc = null; dc = null; try { stale.close(); } catch (x) { /* ignore */ } resetPartial(); }   // v12: a reconnect: carry on where it stopped
      var mine = pc = new RTCPeerConnection({ iceServers: ICE });
      pc.onicecandidate = function (e) { if (e.candidate) api("POST", room + "/send", { token: token, to: "sender", data: { type: "ice", c: e.candidate.toJSON() } }).catch(function () {}); };
      pc.onconnectionstatechange = function () { if (pc === mine && !everOpen && mine.connectionState === "failed" && !ended) blockedMsg(); };
      pc.ondatachannel = function (e) { if (pc === mine) attach(mine, e.channel); };
      pc.setRemoteDescription(sdp).then(function () { pendingIce.forEach(function (c) { pc.addIceCandidate(c).catch(function () {}); }); pendingIce = []; return pc.createAnswer(); })
        .then(function (a) { return pc.setLocalDescription(a); })
        .then(function () { return api("POST", room + "/send", { token: token, to: "sender", data: { type: "answer", sdp: pc.localDescription.toJSON(), cid: cid } }); })
        .catch(function () { if (pc === mine) blockedMsg(); });
    }
    function relayGet(n, gen) {
      if (ended || gen !== relayGen) return;
      fetch("/api/" + room + "/relay/" + me + "/" + n + "?token=" + encodeURIComponent(token) + "&e=" + epoch, { cache: "no-store" }).then(function (r) {
        if (gen !== relayGen || r.status === 409) return;                // the sender's page reloaded: a new loop has started
        if (r.status === 204) return relayGet(n, gen);
        if (r.status === 429 || r.status >= 500) { setTimeout(function () { relayGet(n, gen); }, 2000); return; }   // v9: a hiccup, not the end
        if (!r.ok) { gone(); return; }
        return r.arrayBuffer().then(function (buf) { return unseal(key, buf).catch(function () { badKey(); throw new Error("key"); }); }).then(function (f) { if (gen !== relayGen) return; handleFrame(f); relayGet(n + 1, gen); });
      }).catch(function (e) { if (!ended && e.message !== "key") setTimeout(function () { relayGet(n, gen); }, 1500); });
    }
  }
})();
