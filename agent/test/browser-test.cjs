/* scaredy-agent with the real Scaredy GmCat page (Puppeteer + the local service; PUPPETEER = path to puppeteer). Claude, 2026-12-03.
   Run: start server.py on BASE (see ../README.md), then: node test/browser-test.cjs <scratch folder>
   1. agent sends -> a person's browser receives (checks the page says it arrived and the bytes match)
   2. a person's browser sends (Direct, relay fallback ON) -> agent receives (bytes match; never via the relay)
   3. a person's Encrypted relay link -> the agent refuses it and says why
   4. agents can't make relay/short rooms; a person's browser still can */
const puppeteer = require(process.env.PUPPETEER || "puppeteer");
const { spawn } = require("child_process");
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const BASE = process.env.SCAREDY_URL || "http://127.0.0.1:4387", DIR = process.argv[2], AGENT = path.join(__dirname, "..", "scaredy-agent.mjs");
const sha = f => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
function agent(args) {
  const p = spawn("node", [AGENT, ...args, "--json"], { env: { ...process.env, SCAREDY_URL: BASE } }), events = [];
  let buf = ""; p.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { events.push(JSON.parse(l)); } catch { /* ignore */ } } });
  p.done = new Promise(r => p.on("exit", code => r(code)));
  p.events = events; p.waitFor = async (ev, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = events.find(x => x.event === ev); if (e) return e; await new Promise(r => setTimeout(r, 100)); } throw new Error("no " + ev + " in " + JSON.stringify(events)); };
  return p;
}
const ok = (c, m) => { if (!c) throw new Error("FAIL: " + m); console.log("  ✓ " + m); };
(async () => {
  fs.mkdirSync(DIR, { recursive: true });
  const src = path.join(DIR, "photo.bin"); fs.writeFileSync(src, crypto.randomBytes(5 * 1024 * 1024 + 123));
  const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox"] });
  const ctx = browser, dlDir = path.join(DIR, "downloads"); fs.rmSync(dlDir, { recursive: true, force: true }); fs.mkdirSync(dlDir);
  const vis = sel => sel;
  try {
    console.log("1. agent sends, browser receives");
    const s = agent(["send", src]); const link = (await s.waitFor("link")).link;
    const page = await ctx.newPage();
    const cdp = await page.createCDPSession(); await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true });
    await page.goto(link);
    await page.waitForFunction(() => /ready/.test(document.getElementById("recv-title").textContent), { timeout: 30000 });
    await page.$eval("#r-go", b => b.click());
    await page.waitForFunction(() => /Phew|stopped sharing/.test(document.getElementById("recv-title").textContent), { timeout: 60000 });
    const saved = path.join(dlDir, "photo.bin"); for (let i = 0; i < 100 && !(fs.existsSync(saved) && fs.statSync(saved).size === fs.statSync(src).size); i++) await new Promise(r => setTimeout(r, 200));
    ok(sha(saved) === sha(src), "the browser got the same bytes");
    ok((await s.done) === 0 && s.events.some(e => e.event === "done"), "the agent finished and stopped sharing");
    await page.close();

    console.log("2. browser sends (Direct, fallback on), agent receives");
    const sp = await ctx.newPage(); await sp.goto(BASE + "/");
    await (await sp.$("#file")).uploadFile(src); ok(await sp.$eval("#fallback", e => e.checked), "relay fallback is switched on in the page");
    await sp.$eval("#start", b => b.click()); await sp.waitForFunction(() => document.getElementById("link").value.includes("#"), { timeout: 15000 });
    const plink = await sp.$eval("#link", e => e.value);
    const out = path.join(DIR, "recv"); fs.rmSync(out, { recursive: true, force: true });
    const g = agent(["get", plink, "--out", out]);
    ok((await g.done) === 0, "the agent received everything");
    ok(sha(path.join(out, "photo.bin")) === sha(src), "the agent got the same bytes");
    ok(g.events.some(e => e.event === "connected"), "it came over Direct");
    await sp.close();

    console.log("3. a person's Encrypted relay link");
    const rp = await ctx.newPage(); await rp.goto(BASE + "/");
    await (await rp.$("#file")).uploadFile(src); await rp.$eval('input[name="mode"][value="relay"]', b => b.click()); await rp.$eval("#start", b => b.click());
    await rp.waitForFunction(() => document.getElementById("link").value.includes("#"), { timeout: 15000 });
    const g2 = agent(["get", await rp.$eval("#link", e => e.value), "--out", path.join(DIR, "recv2")]);
    ok((await g2.done) === 2 && g2.events.some(e => e.event === "relay_link"), "the agent refuses relay links and says why");
    await rp.close();

    console.log("4. room rules");
    const mk = async (mode, headers, agentField) => (await fetch(BASE + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ mode, key: "k".repeat(22), ...(agentField ? { agent: { name: "test-agent", version: "1" } } : {}) }) })).status;
    ok(await mk("relay", {}, true) === 403, "agent relay room refused");
    ok(await mk("short", {}, false) === 403, "script (no Origin) Short link refused");
    const human = await ctx.newPage(); await human.goto(BASE + "/");
    const st = await human.evaluate(async () => (await fetch("/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "relay" }) })).status);
    ok(st === 201, "a person's browser can still make a relay room");
    console.log("ALL PASSED");
  } finally { await browser.close(); }
})().catch(e => { console.error(e.message); process.exit(1); });
