// Jarvis: one voice/typed command center for the whole house.
// Runs inside Server Hub. Talks to:
//   - TV Remote Hub (tv-hub) for TVs, Sonos, Spotify, MagicLight lights and presets
//   - Server Hub for starting, stopping, restarting and updating your local apps
//   - Jarvis Agent on each Windows PC (lock, sleep, monitors, volume, media, open/close apps, macros)
//   - Your own Alexa skill, through a private ntfy.sh relay (no port forwarding)
//   - GitHub (public info about your Pages sites) and, optionally, Ollama for fuzzy requests

const express = require("express");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const dgram = require("dgram");
const https = require("https");
const http = require("http");

const VERSION = "1.1.2";
const PORT = Number(process.env.PORT) || 4100;
const HUB = process.env.SERVER_HUB_URL || `http://127.0.0.1:${process.env.HUB_PORT || 4000}`;
const RELAY = (process.env.JARVIS_RELAY || "https://ntfy.sh").replace(/\/+$/, "");
const CFG_FILE = path.join(__dirname, "jarvis.json");
const AGENT_FILE = path.join(__dirname, "agent", "JarvisAgent.ps1");

const rand = (n) => crypto.randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
const readJson = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };

// ---------- settings (jarvis.json is a keep file, so it survives updates) ----------
const DEFAULT_MACROS = [
  { name: "Goodnight", lines: ["turn off all tvs", "lights off", "pause the music", "gaming pc monitors off", "lock the gaming pc"] },
  { name: "Movie night", lines: ["lights 20%", "switch the sonos to tv"] },
  { name: "Game time", lines: ["open discord on the gaming pc", "lights blue"] },
];
let cfg = readJson(CFG_FILE, {});
cfg.relayId = cfg.relayId || "jv" + rand(22);
cfg.secret = cfg.secret || rand(32);
cfg.agentKey = cfg.agentKey || rand(20);
cfg.pcs = cfg.pcs || {
  "garrott": { name: "Gaming PC", words: ["gaming pc", "gaming computer", "main pc", "my pc", "desktop"] },
  "desktop-dld68sp": { name: "Server PC", words: ["server pc", "server computer", "other pc"] },
};
cfg.defaultPc = cfg.defaultPc || "garrott";
cfg.macros = cfg.macros || DEFAULT_MACROS;
cfg.ollama = cfg.ollama || { url: "", model: "llama3.1:8b" };
cfg.github = cfg.github || "lgw2222";
cfg.tvHubUrl = cfg.tvHubUrl || "";
cfg.alexaSkillId = cfg.alexaSkillId || "";
const saveCfg = () => fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
saveCfg();

const history = []; // last commands, for the dashboard
const remember = (source, text, reply) => { history.unshift({ at: Date.now(), source, text, say: reply.say, ok: reply.ok !== false }); history.length = Math.min(history.length, 40); };

// ---------- small HTTP helper (works the same on any Node version) ----------
function request(url, { method = "GET", body, headers = {}, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const data = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = lib.request(u, { method, headers: { "User-Agent": "Jarvis-Hub", ...(data && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (buf += d));
      res.on("end", () => { let json = null; try { json = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, text: buf, json }); });
    });
    req.setTimeout(timeout, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------- text helpers ----------
const norm = (s) => String(s || "").toLowerCase().replace(/[’']/g, "")
  .replace(/\bp\.?\s*c\b\.?/g, "pc").replace(/\bt\.?\s*v\b\.?(s\b)?/g, (m, plural) => (plural ? "tvs" : "tv")).replace(/[^a-z0-9%:.\\/ -]+/g, " ").replace(/\s+/g, " ").trim();
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const ago = (ms) => { const s = Math.round(ms / 1000); return s < 90 ? `${s} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : s < 172800 ? `${Math.round(s / 3600)} hours` : `${Math.round(s / 86400)} days`; };
const words = (list) => list.length <= 1 ? list.join("") : list.slice(0, -1).join(", ") + " and " + list[list.length - 1];

// ---------- Server Hub ----------
let hubCache = { at: 0, data: null };
async function hubApps(force) {
  if (!force && hubCache.data && Date.now() - hubCache.at < 15000) return hubCache.data;
  try {
    const r = await request(`${HUB}/api/apps`, { timeout: 4000 });
    if (r.json) hubCache = { at: Date.now(), data: r.json };
  } catch { hubCache = { at: Date.now(), data: null }; }
  return hubCache.data;
}
async function hubAction(slug, action) {
  const url = action === "update" ? `${HUB}/api/apps/${slug}/update` : `${HUB}/api/apps/${slug}/${action}`;
  const r = await request(url, { method: "POST", body: {}, timeout: 60000 });
  hubCache.at = 0;
  if (r.status >= 400) throw new Error((r.json && r.json.error) || `Server Hub said ${r.status}`);
  return r.json || {};
}
const GENERIC = new Set(["app", "apps", "server", "hub", "the app", "servers"]);
const appWords = (a) => {
  const base = [norm(a.name), norm(a.slug.replace(/-/g, " "))];
  if (a.slug === "tv-hub") base.push("tv hub", "tv remote", "remote hub", "tv app", "remote app");
  if (a.slug === "app" || /network/i.test(a.name)) base.push("network map", "network app");
  if (a.slug === "jarvis") base.push("jarvis");
  return [...new Set(base.filter((w) => w && w.length > 2 && !GENERIC.has(w)))];
};

// ---------- TV Remote Hub ----------
async function tvHubUrl() {
  if (cfg.tvHubUrl) return cfg.tvHubUrl.replace(/\/+$/, "");
  const h = await hubApps();
  const tv = h && h.apps.find((a) => a.slug === "tv-hub");
  return tv ? `http://127.0.0.1:${tv.port}` : "http://127.0.0.1:3000";
}
async function tvCommand(text) {
  const base = await tvHubUrl();
  try {
    const r = await request(`${base}/api/command`, { method: "POST", body: { text }, timeout: 15000 });
    if (r.status < 400 && r.json) {
      const bad = (r.json.results || []).filter((x) => x && x.ok === false);
      const say = r.json.did + (bad.length ? `. ${bad.length} of them didn't respond.` : ".");
      return { ok: true, say };
    }
    return { ok: false, say: (r.json && r.json.error) || "The TV hub didn't understand that.", notUnderstood: /didn.t catch/i.test((r.json && r.json.error) || "") };
  } catch (e) {
    return { ok: false, say: "I can't reach the TV Remote Hub. Is it running in Server Hub?", offline: true };
  }
}

// ---------- PC agents ----------
const agents = new Map(); // id -> { id, host, user, info, lastSeen, queue: [], waiter }
const pending = new Map(); // jobId -> { resolve, timer }
const online = (a) => a && Date.now() - a.lastSeen < 70000;
function pcLabel(id) { return (cfg.pcs[id] && cfg.pcs[id].name) || (agents.get(id) || {}).host || id; }
function touchAgent(id, extra = {}) {
  let a = agents.get(id);
  if (!a) { a = { id, queue: [], waiter: null }; agents.set(id, a); }
  Object.assign(a, extra, { lastSeen: Date.now() });
  if (!cfg.pcs[id]) { cfg.pcs[id] = { name: extra.host || id, words: [norm(extra.host || id)] }; saveCfg(); }
  if (extra.info && extra.info.mac && cfg.pcs[id].mac !== extra.info.mac) { cfg.pcs[id].mac = extra.info.mac; cfg.pcs[id].ip = extra.info.ip; saveCfg(); }
  return a;
}
function sendJob(id, action, args = {}, timeout = 15000) {
  const a = agents.get(id);
  if (!online(a)) return Promise.resolve({ ok: false, say: `The ${pcLabel(id)} isn't connected to Jarvis. It needs to be on, logged in, and have the Jarvis Agent installed.` });
  const job = { id: rand(10), action, args };
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(job.id); resolve({ ok: false, say: `The ${pcLabel(id)} didn't answer.` }); }, timeout);
    pending.set(job.id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, timer });
    if (a.waiter) { const w = a.waiter; a.waiter = null; w.json(job); } else a.queue.push(job);
  });
}
function wakePc(id) {
  const pc = cfg.pcs[id];
  if (!pc || !pc.mac) return { ok: false, say: `I don't know the ${pcLabel(id)}'s network address yet. Run the agent on it once while it's on.` };
  const mac = Buffer.from(pc.mac.replace(/[^0-9a-f]/gi, ""), "hex");
  const pkt = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(mac)]);
  const sock = dgram.createSocket("udp4");
  sock.bind(() => {
    sock.setBroadcast(true);
    const targets = ["255.255.255.255", pc.ip ? pc.ip.replace(/\.\d+$/, ".255") : "192.168.1.255"];
    let left = targets.length * 2;
    for (const t of targets) for (const port of [9, 7]) sock.send(pkt, port, t, () => { if (--left === 0) sock.close(); });
  });
  return { ok: true, say: `Sent a wake-up signal to the ${pcLabel(id)}. Wake on LAN has to be turned on in its BIOS and network adapter settings.` };
}

// ---------- GitHub sites ----------
let sitesCache = { at: 0, list: [] };
async function sites(force) {
  if (!force && sitesCache.list.length && Date.now() - sitesCache.at < 3600000) return sitesCache.list;
  try {
    const r = await request(`https://api.github.com/users/${cfg.github}/repos?per_page=100&sort=pushed`, { headers: { Accept: "application/vnd.github+json" }, timeout: 10000 });
    if (Array.isArray(r.json)) sitesCache = { at: Date.now(), list: r.json.map((x) => ({ name: x.name, pushed: x.pushed_at, url: x.homepage || `https://${cfg.github}.github.io/${x.name}/`, repo: x.html_url, pages: !!x.has_pages, desc: x.description || "" })) };
  } catch {}
  return sitesCache.list;
}
const siteWords = (s) => [norm(s.name.replace(/[-_.]+/g, " ")), norm(s.name)];
async function findSite(text) {
  const list = await sites();
  let best = null;
  for (const s of list) for (const w of siteWords(s)) if (w.length > 2 && new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text) && (!best || w.length > best.len)) best = { s, len: w.length };
  return best && best.s;
}

// ---------- the brain ----------
const WEB = {
  "youtube tv": "https://tv.youtube.com", youtube: "https://www.youtube.com", twitch: "https://www.twitch.tv", netflix: "https://www.netflix.com",
  "prime video": "https://www.amazon.com/gp/video/storefront", "amazon prime": "https://www.amazon.com/gp/video/storefront", hulu: "https://www.hulu.com",
  "paramount plus": "https://www.paramountplus.com", "paramount+": "https://www.paramountplus.com", espn: "https://www.espn.com", gmail: "https://mail.google.com",
  "google drive": "https://drive.google.com", "pages launcher": `https://lgw2222.github.io/url-upload/`, "url launcher": `https://lgw2222.github.io/url-upload/`,
  claude: "https://claude.ai", chatgpt: "https://chatgpt.com", github: "https://github.com/lgw2222",
};
let confirmWaiting = null; // { what, run, until }

function findPc(text) {
  let best = null;
  for (const [id, pc] of Object.entries(cfg.pcs)) for (const w of [...(pc.words || []), norm(pc.name)]) {
    if (w && new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text) && (!best || w.length > best.len)) best = { id, len: w.length, w };
  }
  if (best) return best;
  if (/\b(monitor|monitors)\b/.test(text) && !/\b(tv|tvs)\b/.test(text)) return { id: cfg.defaultPc, len: 0, w: "" };
  if (/\b(computer|pc)\b/.test(text)) return { id: cfg.defaultPc, len: 0, w: (text.match(/\b(the |my )?(computer|pc)\b/) || [""])[0] };
  return null;
}
const stripPc = (text, m) => (m && m.w ? text.replace(new RegExp(`\\s*\\b(on |in |to |from |for )?(the |my )?${m.w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}('s|s)?\\b`), " ") : text).replace(/^[\s:,]+/, "").replace(/\s+/g, " ").trim();

async function pcCommand(id, text, ctx) {
  const name = pcLabel(id);
  const confirm = (what, fn) => { confirmWaiting = { what, run: fn, until: Date.now() + 45000 }; return { ok: true, confirm: true, say: `Are you sure you want to ${what}? Say yes to confirm.` }; };
  let m;
  if (/^(run|execute)\s+(.+)/.test(text)) {
    if (!ctx.trusted) return { ok: false, say: "For safety, programs can only be run from a macro you saved in the Jarvis dashboard." };
    return sendJob(id, "run", { cmd: text.replace(/^(run|execute)\s+/, "") }, 20000);
  }
  if (/\b(wake( up)?|turn on|power on|boot( up)?|switch on)\b/.test(text) && !/\b(monitor|monitors|screen|screens|display|displays)\b/.test(text) && !online(agents.get(id))) return wakePc(id);
  if (/\bcancel( the)? (shut ?down|restart|reboot)\b|\babort\b/.test(text)) return sendJob(id, "cancel");
  if (/\b(monitor|monitors|screen|screens|display|displays)\b/.test(text)) return sendJob(id, /\b(on|wake|back)\b/.test(text) && !/\boff\b/.test(text) ? "monitorson" : "monitorsoff");
  if (/\block\b/.test(text)) return sendJob(id, "lock");
  if (/\b(sleep|hibernate|suspend)\b/.test(text)) return sendJob(id, "sleep");
  if (/\b(restart|reboot)\b/.test(text)) return ctx.confirmed ? sendJob(id, "restart") : confirm(`restart the ${name}`, () => sendJob(id, "restart"));
  if (/\b(shut ?down|turn off|power off|switch off)\b/.test(text) && !/\b(close|quit)\b/.test(text)) return ctx.confirmed ? sendJob(id, "shutdown") : confirm(`shut down the ${name}`, () => sendJob(id, "shutdown"));
  if ((m = text.match(/\bvolume (?:to |at )?(\d{1,3})\b|\b(\d{1,3}) ?% volume\b/))) return sendJob(id, "setvolume", { level: Number(m[1] || m[2]) });
  if (/\b(unmute|mute)\b/.test(text)) return sendJob(id, "mute");
  if (/\b(louder|volume up|turn (it )?up)\b/.test(text)) return sendJob(id, "volup", { steps: /\ba lot\b|\bway\b/.test(text) ? 10 : 5 });
  if (/\b(quieter|softer|volume down|turn (it )?down)\b/.test(text)) return sendJob(id, "voldown", { steps: /\ba lot\b|\bway\b/.test(text) ? 10 : 5 });
  if (/\b(what('s| is)|whats) (open|running)\b|\b(list|show)( the)? (apps|programs|windows)\b/.test(text)) return sendJob(id, "apps");
  if ((m = text.match(/^(?:open|launch|start|load|pull up|bring up|go to|show)\s+(?:up\s+)?(?:the\s+|my\s+)?(.+)$/))) return openOnPc(id, m[1]);
  if ((m = text.match(/^(?:close|quit|exit|kill|end|stop)\s+(?:the\s+|my\s+)?(.+?)(?:\s+app)?$/))) return sendJob(id, "close", { name: m[1], force: /^kill\b/.test(text) });
  if (/\b(pause|play|resume)\b/.test(text)) return sendJob(id, "playpause");
  if (/\b(next|skip)\b/.test(text)) return sendJob(id, "next");
  if (/\b(previous|go back|last (song|track))\b/.test(text)) return sendJob(id, "prev");
  if (/\b(status|how is|hows|how s)\b|^is\b.*\bon$|^(is it on|on)$|^$/.test(text)) {
    const a = agents.get(id);
    if (!online(a)) return { ok: true, say: `The ${name} is offline or the agent isn't running.` };
    const i = a.info || {};
    return { ok: true, say: `The ${name} is on${i.uptimeHours != null ? `, up ${i.uptimeHours < 48 ? i.uptimeHours + " hours" : Math.round(i.uptimeHours / 24) + " days"}` : ""}${i.cpu != null ? `, CPU ${i.cpu}%` : ""}${i.ram != null ? `, memory ${i.ram}%` : ""}.` };
  }
  return null;
}
async function openOnPc(id, what) {
  what = what.replace(/\s+(app|application|program|website|site|page)$/, "").trim();
  const site = await findSite(norm(what));
  const webKey = Object.keys(WEB).sort((a, b) => b.length - a.length).find((k) => norm(what) === k || norm(what) === k.replace("+", " plus"));
  if (/^https?:\/\//.test(what)) return sendJob(id, "open", { url: what });
  if (/\.(com|net|org|io|tv|gg|app)\b/.test(what)) return sendJob(id, "open", { url: "https://" + what.replace(/\s+/g, "") });
  if (site && !webKey && norm(what).length >= siteWords(site)[0].length - 2) return sendJob(id, "open", { url: site.url, label: site.name });
  return sendJob(id, "open", { name: what, url: webKey ? WEB[webKey] : "" });
}

async function serverHubCommand(text) {
  const h = await hubApps(true);
  if (!h) return null;
  const verb = (text.match(/\b(restart|reboot|start|stop|update|turn on|turn off|shut down|launch)\b/) || [])[1];
  if (!verb) return null;
  const action = { reboot: "restart", "turn on": "start", launch: "start", "turn off": "stop", "shut down": "stop" }[verb] || verb;
  if (action === "update" && /\b(everything|all( the| my)? apps|all servers|all of them)\b/.test(text)) {
    const out = [];
    for (const a of h.apps.filter((x) => x.slug !== "jarvis")) { try { const r = await hubAction(a.slug, "update"); out.push(`${a.name} ${r.updated ? "updated" : "was up to date"}`); } catch (e) { out.push(`${a.name} failed`); } }
    const self = h.apps.find((x) => x.slug === "jarvis");
    if (self) setTimeout(() => hubAction("jarvis", "update").catch(() => {}), 1500);
    return { ok: true, say: out.join(", ") + (self ? ". Updating myself last." : ".") };
  }
  let best = null;
  for (const a of h.apps) for (const w of appWords(a)) if (w && new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text) && (!best || w.length > best.len)) best = { a, len: w.length };
  if (!best) return null;
  const a = best.a;
  if (a.slug === "jarvis" && action !== "update") {
    if (action === "restart") { setTimeout(() => process.exit(7), 800); return { ok: true, say: "Restarting myself. Give me a few seconds." }; }
    return { ok: false, say: "I can't turn myself off. Use the Server Hub dashboard for that." };
  }
  if (a.slug === "jarvis") { setTimeout(() => hubAction("jarvis", "update").catch(() => {}), 1200); return { ok: true, say: "Checking for a new version of me. If there is one I'll restart." }; }
  try {
    const r = await hubAction(a.slug, action);
    if (action === "update") return { ok: true, say: r.updated ? `${a.name} updated${r.restarted ? " and restarted" : ""}.` : `${a.name} is already up to date.` };
    return { ok: true, say: `${cap({ start: "started", stop: "stopped", restart: "restarted" }[action])} ${a.name}.` };
  } catch (e) { return { ok: false, say: `${a.name}: ${e.message}` }; }
}

async function statusSummary() {
  const parts = [];
  const pcs = Object.keys(cfg.pcs).map((id) => `the ${pcLabel(id)} is ${online(agents.get(id)) ? "on" : "offline"}`);
  if (pcs.length) parts.push(cap(words(pcs)));
  const h = await hubApps(true);
  if (h) {
    const up = h.apps.filter((a) => a.running).map((a) => a.name), down = h.apps.filter((a) => !a.running).map((a) => a.name);
    parts.push(up.length ? `Running in Server Hub: ${words(up)}` : "Nothing is running in Server Hub");
    if (down.length) parts.push(`Stopped: ${words(down)}`);
  } else parts.push("I can't reach Server Hub");
  return { ok: true, say: parts.join(". ") + "." };
}

const HELP = "I can control your TVs, Sonos, lights and presets, both PCs, your Server Hub apps and your sites. Try: turn off all the TVs, lights blue, Sonos volume 30, lock the gaming PC, open Discord on the gaming PC, restart the TV hub, update everything, when did my teams last update, or run goodnight.";

async function handle(raw, ctx = {}) {
  ctx = { depth: 0, ...ctx };
  let text = norm(raw)
    .replace(/^(hey |ok |okay |yo )?jarvis\b[ ,]*/, "")
    .replace(/^(please |can you |could you |would you |will you |i want you to |go ahead and )+/, "")
    .replace(/\s+please$/, "").trim();
  if (!text) return { ok: false, say: "Yes?" };

  // macro lines like "server pc: run C:\Games\Valheim\start_headless_server.bat" (kept exactly as typed)
  const runM = String(raw).match(/^\s*(.+?)\s*:\s*(?:run|execute)\s+(.+)$/i);
  if (runM) {
    const pc = findPc(norm(runM[1]));
    if (!pc) return { ok: false, say: `I don't know a PC called ${runM[1]}.` };
    if (!ctx.trusted) return { ok: false, say: "For safety, programs can only be run from a macro you saved in the Jarvis dashboard." };
    return sendJob(pc.id, "run", { cmd: runM[2].trim() }, 20000);
  }

  // confirmations ("yes" after "are you sure")
  if (/^(yes|yeah|yep|confirm|confirmed|do it|go ahead|sure)\b/.test(text)) {
    if (confirmWaiting && confirmWaiting.until > Date.now()) { const c = confirmWaiting; confirmWaiting = null; return c.run(); }
    return { ok: false, say: "There's nothing waiting for a yes." };
  }
  if (/^(no|nope|cancel|never ?mind|stop)$/.test(text)) { const had = !!confirmWaiting; confirmWaiting = null; return { ok: true, say: had ? "Okay, cancelled." : "Okay." } ; }

  // several commands at once: "lights off then lock the computer"
  if (ctx.depth < 2 && /\s(?:and then|then|after that)\s/.test(text)) {
    const parts = text.split(/\s(?:and then|then|after that)\s/).filter(Boolean);
    const out = [];
    for (const p of parts) out.push((await handle(p, { ...ctx, depth: ctx.depth + 1 })).say);
    return { ok: true, say: out.join(" ") };
  }

  if (/^(help|what can you do|what do you do|commands)\b/.test(text)) return { ok: true, say: HELP };
  if (/^(hi|hello|hey|whats up|sup)$/.test(text)) return { ok: true, say: "Hey Garrott. What do you need?" };
  if (/^(thanks|thank you|thx)\b/.test(text)) return { ok: true, say: "Anytime." };

  // macros
  const mName = text.replace(/^(run|start|do|activate|play|set up|setup|its|it is|time for)\s+/, "").replace(/\s+(macro|mode|routine|scene)$/, "");
  const macro = cfg.macros.find((x) => norm(x.name) === mName) || cfg.macros.find((x) => norm(x.name).length > 3 && text === norm(x.name));
  if (macro && ctx.depth < 3) {
    const out = [];
    for (const line of macro.lines) {
      const r = await handle(line, { ...ctx, trusted: true, depth: ctx.depth + 1, quietMacro: true });
      out.push(r.ok === false ? `${line}: ${r.say}` : null);
    }
    const fails = out.filter(Boolean);
    return { ok: !fails.length, say: `${macro.name} is set.${fails.length ? " Problems: " + fails.join(" ") : ""}` };
  }

  // whole-house status
  if (/^(status|system status|whats (running|online|on)|what is (running|online)|how is everything|hows everything|report)\b/.test(text) && !findPc(text)) return statusSummary();

  // site info: "when did my teams last update"
  if (/\b(last (update|updated|change|changed|upload|uploaded)|updated last)\b/.test(text)) {
    const s = await findSite(text);
    if (s) {
      try {
        const r = await request(`https://api.github.com/repos/${cfg.github}/${s.name}/commits?per_page=1`, { headers: { Accept: "application/vnd.github+json" } });
        const c = Array.isArray(r.json) && r.json[0];
        if (c) return { ok: true, say: `${s.name} was last changed ${ago(Date.now() - Date.parse(c.commit.author.date))} ago: ${c.commit.message.split("\n")[0]}.` };
      } catch {}
      return { ok: true, say: `${s.name} was last pushed ${ago(Date.now() - Date.parse(s.pushed))} ago.` };
    }
  }

  // Server Hub apps: restart/stop/start/update
  const hubR = await serverHubCommand(text);
  if (hubR) return hubR;

  // PCs
  const pcM = findPc(text);
  if (pcM) {
    const rest = stripPc(text, pcM);
    const r = await pcCommand(pcM.id, rest, ctx);
    if (r) return r;
  }

  // TVs, Sonos, Spotify, lights, presets
  const tv = await tvCommand(text);
  if (tv.ok || !tv.notUnderstood) {
    if (tv.ok || !/^(open|launch|start|close|quit) /.test(text)) return tv;
  }

  // "open discord" with no TV or PC named -> the default PC
  if (/^(open|launch|start|pull up|bring up|close|quit|go to)\s/.test(text)) {
    const r = await pcCommand(cfg.defaultPc, text, ctx);
    if (r) return r;
  }

  // fuzzy requests -> Ollama (optional)
  if (cfg.ollama.url && !ctx.noLlm) {
    const r = await askOllama(raw);
    if (r && r.command) return handle(r.command, { ...ctx, noLlm: true, depth: ctx.depth + 1 });
    if (r && r.say) return { ok: true, say: r.say };
  }
  return { ok: false, say: tv.offline ? tv.say : `I didn't catch that. ${tv.notUnderstood ? "Try something like turn off all the TVs, lock the gaming PC, or restart the TV hub." : tv.say}` };
}

async function askOllama(text) {
  const h = await hubApps();
  const sys = `You are Jarvis, Garrott's home assistant. Turn his request into ONE short command that Jarvis understands, or answer briefly if it is just a question.
Reply ONLY with JSON: {"command":"..."} or {"say":"..."}.
Commands Jarvis understands:
- TVs: "turn off all tvs", "espn on the hisense", "netflix on the roku ultra", "pause the tcl", "volume up on the insignia", "search for ted lasso on the tcl", or a preset name.
- Music: "play <song or playlist> on <sonos room>", "pause the music", "sonos volume 30", "group all speakers", "switch the sonos to tv".
- Lights: "lights off", "lights blue", "lights 40%", "<light name> red".
- PCs (${Object.values(cfg.pcs).map((p) => p.name).join(", ")}): "lock the gaming pc", "gaming pc monitors off", "open <app> on the gaming pc", "close <app> on the server pc", "gaming pc volume 30", "pause on the gaming pc", "sleep the server pc".
- Server Hub apps (${h ? h.apps.map((a) => a.name).join(", ") : "tv hub, network map"}): "restart the tv hub", "update everything", "status".
- Macros: ${cfg.macros.map((m) => '"' + m.name + '"').join(", ")}.`;
  try {
    const r = await request(`${cfg.ollama.url.replace(/\/+$/, "")}/api/chat`, { method: "POST", timeout: 20000, body: { model: cfg.ollama.model, stream: false, format: "json", messages: [{ role: "system", content: sys }, { role: "user", content: text }] } });
    const content = r.json && r.json.message && r.json.message.content;
    return content ? JSON.parse(content) : null;
  } catch { return null; }
}

// ---------- Alexa relay (ntfy.sh, private random topics + HMAC signatures) ----------
const topics = () => ({ cmd: `${cfg.relayId}-c`, reply: `${cfg.relayId}-r` });
const hmac = (s) => crypto.createHmac("sha256", cfg.secret).update(s).digest("hex");
const relay = { connected: false, since: 0, last: null, error: "", count: 0, seenTime: 0, reconnects: 0 };
const seenNonces = new Map();
let relayReq = null;
function publish(topic, obj) { return request(`${RELAY}/${topic}`, { method: "POST", body: JSON.stringify(obj), headers: { "Content-Type": "text/plain" }, timeout: 8000 }); }
async function onRelayMessage(raw) {
  let m; try { m = JSON.parse(raw); } catch { return; }
  if (!m || !m.n || typeof m.t !== "string") return;
  let okSig = false;
  try { okSig = typeof m.sig === "string" && crypto.timingSafeEqual(Buffer.from(m.sig), Buffer.from(hmac(`${m.n}|${m.ts}|${m.t}`))); } catch {}
  if (!okSig) { relay.error = "Ignored a message with a bad signature (old skill code?)"; remember("alexa", m.t, { ok: false, say: "Ignored: bad signature. Paste Block 2 into the Cloudflare Worker again." }); return; }
  if (seenNonces.has(m.n)) return;
  if (Math.abs(Date.now() / 1000 - Number(m.ts)) > 120) { remember("alexa", m.t, { ok: false, say: "Arrived too late to answer (relay delay)." }); return; }
  seenNonces.set(m.n, Date.now()); for (const [k, t] of seenNonces) if (Date.now() - t > 600000) seenNonces.delete(k);
  relay.count++; relay.last = Date.now();
  const reply = await handle(m.t, { source: m.src || "alexa" }).catch((e) => ({ ok: false, say: "Something went wrong: " + e.message }));
  remember(m.src || "alexa", m.t, reply);
  await publish(topics().reply, { n: m.n, ok: reply.ok !== false, confirm: !!reply.confirm, say: reply.say, sig: hmac(`${m.n}|${reply.say}`) }).catch(() => {});
}
function startRelay() {
  // ask for anything sent while we were disconnected, so a command is never lost on a reconnect
  const since = relay.seenTime ? relay.seenTime - 5 : Math.floor(Date.now() / 1000) - 20;
  const url = new URL(`${RELAY}/${topics().cmd}/json?since=${since}`);
  const lib = url.protocol === "https:" ? https : http;
  let lastData = Date.now();
  const req = lib.get(url, { headers: { "User-Agent": "Jarvis-Hub" } }, (res) => {
    if (res.statusCode !== 200) { relay.error = `Relay answered ${res.statusCode}`; res.resume(); return; }
    relay.connected = true; relay.since = Date.now(); relay.error = "";
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (d) => {
      lastData = Date.now(); buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { const ev = JSON.parse(line); if (ev.time) relay.seenTime = Math.max(relay.seenTime, Number(ev.time)); if (ev.event === "message") onRelayMessage(ev.message); } catch {}
      }
    });
    res.on("end", () => { relay.connected = false; });
  });
  relayReq = req;
  req.on("error", (e) => { relay.connected = false; relay.error = e.message; console.log("Relay: " + e.message); });
  req.on("close", () => { relay.connected = false; clearInterval(watch); if (relayReq === req) { relay.reconnects++; setTimeout(startRelay, /^Relay answered 429/.test(relay.error) ? 30000 : 3000); } });
  // ntfy sends a keepalive every 45 s; if nothing arrives for 65 s the connection is dead, so reconnect
  const watch = setInterval(() => { if (Date.now() - lastData > 65000) req.destroy(new Error("relay went quiet, reconnecting")); }, 5000);
}
function restartRelay() { const r = relayReq; relayReq = null; if (r) r.destroy(); startRelay(); }

// Same round trip the Alexa skill does, so the dashboard can prove it works
function relayRoundTrip(text) {
  return new Promise((resolve) => {
    const n = rand(12), ts = Math.floor(Date.now() / 1000), t0 = Date.now();
    const url = new URL(`${RELAY}/${topics().reply}/json?since=${ts - 5}`);
    const lib = url.protocol === "https:" ? https : http;
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sub.destroy(); } catch {} resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, say: "No answer through the relay within 8 seconds." }), 8000);
    const sub = lib.get(url, { headers: { "User-Agent": "Jarvis-Hub" } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        buf += d; let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try { const ev = JSON.parse(line); if (ev.event === "message") { const m = JSON.parse(ev.message); if (m.n === n) finish({ ok: true, ms: Date.now() - t0, say: m.say }); } } catch {}
        }
      });
      setTimeout(() => publish(topics().cmd, { n, ts, t: text, src: "test", sig: hmac(`${n}|${ts}|${text}`) }).catch((e) => finish({ ok: false, say: e.message })), 300);
    });
    sub.on("error", (e) => finish({ ok: false, say: e.message }));
  });
}

// ---------- Alexa skill files (filled in with this hub's private relay) ----------
const SLOT_SAMPLES = ["turn off all the tvs", "turn on the tvs", "espn on the hisense", "netflix on the roku ultra", "pause the tcl", "lights off", "lights blue",
  "lights fifty percent", "turn on the lights", "pause the music", "play the music", "sonos volume thirty", "group all speakers", "switch the sonos to tv",
  "play my chill vibes playlist", "lock the gaming pc", "lock the computer", "gaming pc monitors off", "turn the monitors back on", "open discord on the gaming pc",
  "open youtube tv on the gaming pc", "close chrome on the server pc", "put the server pc to sleep", "restart the gaming pc", "shut down the server pc",
  "wake up the gaming pc", "gaming pc volume thirty", "mute the computer", "pause on the gaming pc", "skip the song on the computer", "restart the tv hub",
  "update the network map", "update everything", "status", "what's running", "how is the server pc", "when did my teams last update", "open pages launcher",
  "run goodnight", "movie night", "game time", "goodnight", "cancel the shutdown", "what's open on the gaming pc", "start the tv hub", "stop the network map"];
function alexaModel() {
  return {
    interactionModel: {
      languageModel: {
        invocationName: "jarvis hub",
        intents: [
          { name: "CommandIntent", slots: [{ name: "command", type: "JARVIS_COMMAND" }], samples: ["{command}", "to {command}", "please {command}", "can you {command}"] },
          { name: "AMAZON.CancelIntent", samples: [] }, { name: "AMAZON.HelpIntent", samples: [] }, { name: "AMAZON.StopIntent", samples: [] },
          { name: "AMAZON.NavigateHomeIntent", samples: [] }, { name: "AMAZON.FallbackIntent", samples: [] },
          { name: "AMAZON.YesIntent", samples: [] }, { name: "AMAZON.NoIntent", samples: [] },
        ],
        types: [{ name: "JARVIS_COMMAND", values: [...new Set([...SLOT_SAMPLES, ...cfg.macros.map((m) => norm(m.name))])].map((v) => ({ name: { value: v } })) }],
      },
    },
  };
}
function alexaCode() {
  const tpl = fs.readFileSync(path.join(__dirname, "alexa", "worker.js"), "utf8");
  return tpl.replace("__RELAY__", RELAY).replace("__CMD__", topics().cmd).replace("__REPLY__", topics().reply).replace("__SECRET__", cfg.secret).replace("__SKILLID__", cfg.alexaSkillId);
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));
const lanIp = () => {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, l]) => (l || []).map((i) => ({ ...i, name }))).filter((i) => i.family === "IPv4" && !i.internal);
  const score = (i) => (/^192\.168\./.test(i.address) ? 3 : /^10\./.test(i.address) ? 2 : 0) - (/virtual|vethernet|vmware|vbox|hyper-v|zerotier|tailscale|wsl|loopback|vpn/i.test(i.name) ? 5 : 0);
  all.sort((a, b) => score(b) - score(a));
  return (all[0] || {}).address || "localhost";
};
const publicBase = (req) => { const h = String(req.headers.host || ""); return /^(localhost|127\.)/.test(h) || !h ? `http://${lanIp()}:${PORT}` : `http://${h}`; };

app.post("/api/do", wrap(async (req, res) => {
  const text = String((req.body || {}).text || "");
  const reply = await handle(text, { source: "dashboard" });
  remember("dashboard", text, reply);
  res.json(reply);
}));

app.get("/api/state", wrap(async (req, res) => {
  const h = await hubApps();
  res.json({
    version: VERSION,
    host: os.hostname(),
    address: publicBase(req),
    relay: { ...relay, cmd: topics().cmd },
    hub: h ? { ok: true, apps: h.apps.map((a) => ({ slug: a.slug, name: a.name, running: a.running, port: a.port, url: `http://${lanIp()}:${a.port}`, autostart: a.autostart })) } : { ok: false, apps: [] },
    tvHub: await tvHubUrl(),
    pcs: Object.entries(cfg.pcs).map(([id, p]) => { const a = agents.get(id); return { id, name: p.name, words: p.words || [], online: online(a), lastSeen: a ? a.lastSeen : 0, info: a ? a.info : null, isDefault: id === cfg.defaultPc, canWake: !!p.mac }; }),
    macros: cfg.macros,
    ollama: cfg.ollama,
    history,
  });
}));

app.post("/api/pc/:id", wrap(async (req, res) => {
  const { action, args } = req.body || {};
  if (action === "wake") return res.json(wakePc(req.params.id));
  if (!["lock", "sleep", "restart", "shutdown", "cancel", "monitorsoff", "monitorson", "volup", "voldown", "mute", "setvolume", "playpause", "next", "prev", "open", "close", "apps"].includes(action)) return res.status(400).json({ error: "Unknown action" });
  res.json(await sendJob(req.params.id, action, args || {}));
}));
app.post("/api/pcs/:id", (req, res) => {
  const p = cfg.pcs[req.params.id]; if (!p) return res.status(404).json({ error: "No such PC" });
  const b = req.body || {};
  if (b.name) p.name = String(b.name).slice(0, 40);
  if (Array.isArray(b.words)) p.words = b.words.map(norm).filter(Boolean).slice(0, 12);
  if (b.isDefault) cfg.defaultPc = req.params.id;
  saveCfg(); res.json({ ok: true });
});
app.delete("/api/pcs/:id", (req, res) => { delete cfg.pcs[req.params.id]; agents.delete(req.params.id); saveCfg(); res.json({ ok: true }); });

app.post("/api/app/:slug/:action", wrap(async (req, res) => {
  if (!["start", "stop", "restart", "update"].includes(req.params.action)) return res.status(400).json({ error: "Unknown action" });
  res.json(await hubAction(req.params.slug, req.params.action));
}));

app.get("/api/sites", wrap(async (req, res) => res.json({ user: cfg.github, sites: await sites(req.query.refresh === "1") })));

app.post("/api/macros", (req, res) => {
  const list = Array.isArray((req.body || {}).macros) ? req.body.macros : null;
  if (!list) return res.status(400).json({ error: "macros list required" });
  cfg.macros = list.map((m) => ({ name: String(m.name || "").trim().slice(0, 40), lines: (Array.isArray(m.lines) ? m.lines : []).map((l) => String(l).trim()).filter(Boolean).slice(0, 30) })).filter((m) => m.name && m.lines.length);
  saveCfg(); res.json({ ok: true, macros: cfg.macros });
});

app.post("/api/settings", (req, res) => {
  const b = req.body || {};
  if (b.ollama) cfg.ollama = { url: String(b.ollama.url || "").trim(), model: String(b.ollama.model || "llama3.1:8b").trim() };
  if (b.tvHubUrl !== undefined) cfg.tvHubUrl = String(b.tvHubUrl).trim();
  if (b.alexaSkillId !== undefined) {
    const id = String(b.alexaSkillId).trim();
    if (id && !/^amzn1\.ask\.skill\.[0-9a-f-]{20,}$/i.test(id)) return res.status(400).json({ error: "That doesn't look like a skill ID. It starts with amzn1.ask.skill." });
    cfg.alexaSkillId = id;
  }
  saveCfg(); res.json({ ok: true });
});

app.get("/api/alexa/skill", (req, res) => res.json({ invocation: "jarvis hub", skillId: cfg.alexaSkillId, model: JSON.stringify(alexaModel(), null, 2), code: alexaCode() }));
app.post("/api/relay/test", wrap(async (req, res) => res.json(await relayRoundTrip(String((req.body || {}).text || "status")))));
app.post("/api/relay/new", (req, res) => { cfg.relayId = "jv" + rand(22); cfg.secret = rand(32); saveCfg(); restartRelay(); res.json({ ok: true }); });

// ---------- PC agent endpoints ----------
const agentOk = (req) => (req.query.key || (req.body || {}).key) === cfg.agentKey;
const agentHash = () => { try { return crypto.createHash("sha1").update(fs.readFileSync(AGENT_FILE)).digest("hex").slice(0, 12); } catch { return ""; } };
app.post("/api/agent/hello", (req, res) => {
  if (!agentOk(req)) return res.status(403).json({ error: "bad key" });
  const b = req.body || {};
  const id = norm(b.id || "").replace(/\s/g, "-"); if (!id) return res.status(400).json({ error: "id" });
  touchAgent(id, { host: b.host, user: b.user, info: b.info || {} });
  res.json({ ok: true, name: pcLabel(id), agentVersion: agentHash() });
});
app.get("/api/agent/poll", (req, res) => {
  if (!agentOk(req)) return res.status(403).json({ error: "bad key" });
  const id = norm(req.query.id || "").replace(/\s/g, "-"); if (!id) return res.status(400).end();
  const a = touchAgent(id);
  if (a.queue.length) return res.json(a.queue.shift());
  if (a.waiter) { try { a.waiter.status(204).end(); } catch {} }
  a.waiter = res;
  const t = setTimeout(() => { if (a.waiter === res) { a.waiter = null; res.status(204).end(); } }, 25000);
  req.on("close", () => { clearTimeout(t); if (a.waiter === res) a.waiter = null; });
});
app.post("/api/agent/result", (req, res) => {
  if (!agentOk(req)) return res.status(403).json({ error: "bad key" });
  const b = req.body || {};
  const p = pending.get(b.jobId);
  if (p) { pending.delete(b.jobId); p.resolve({ ok: b.ok !== false, say: String(b.say || "Done."), data: b.data }); }
  res.json({ ok: true });
});
app.get("/agent/JarvisAgent.ps1", (req, res) => res.type("text/plain").sendFile(AGENT_FILE));
app.get("/agent/Install-Jarvis-Agent.cmd", (req, res) => {
  const hub = publicBase(req);
  const lines = [
    "@echo off",
    "title Jarvis Agent installer",
    `set "HUB=${hub}"`,
    'set "DIR=%LOCALAPPDATA%\\JarvisAgent"',
    'if not exist "%DIR%" mkdir "%DIR%"',
    "echo Installing Jarvis Agent for %USERNAME% on %COMPUTERNAME% ...",
    "powershell -NoProfile -ExecutionPolicy Bypass -Command \"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'powershell.exe' -and $_.ProcessId -ne $PID -and $_.CommandLine -like '*JarvisAgent.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }\"",
    "powershell -NoProfile -ExecutionPolicy Bypass -Command \"try { Invoke-WebRequest -UseBasicParsing '%HUB%/agent/JarvisAgent.ps1' -OutFile '%DIR%\\JarvisAgent.ps1'; exit 0 } catch { exit 1 }\"",
    "if errorlevel 1 goto failed",
    `> "%DIR%\\config.json" echo {"hub":"%HUB%","key":"${cfg.agentKey}"}`,
    '> "%DIR%\\start.vbs" echo CreateObject("WScript.Shell").Run "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""%DIR%\\JarvisAgent.ps1""", 0, False',
    'copy /y "%DIR%\\start.vbs" "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Jarvis Agent.vbs" >nul',
    'wscript "%DIR%\\start.vbs"',
    "echo.",
    "echo Done. Jarvis can now control this PC. It starts by itself every time you log in.",
    "echo You can close this window.",
    "pause",
    "exit /b 0",
    ":failed",
    "echo.",
    "echo Couldn't reach Jarvis at %HUB%. Make sure this PC is on the home network and Jarvis is running in Server Hub.",
    "pause",
    "exit /b 1",
  ];
  res.set("Content-Disposition", 'attachment; filename="Install-Jarvis-Agent.cmd"').type("application/octet-stream").send(lines.join("\r\n") + "\r\n");
});
app.get("/agent/Uninstall-Jarvis-Agent.cmd", (req, res) => {
  const lines = [
    "@echo off",
    "powershell -NoProfile -ExecutionPolicy Bypass -Command \"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'powershell.exe' -and $_.ProcessId -ne $PID -and $_.CommandLine -like '*JarvisAgent.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }\"",
    'del "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Jarvis Agent.vbs" 2>nul',
    'rmdir /s /q "%LOCALAPPDATA%\\JarvisAgent" 2>nul',
    "echo Jarvis Agent removed from this PC.",
    "pause",
  ];
  res.set("Content-Disposition", 'attachment; filename="Uninstall-Jarvis-Agent.cmd"').type("application/octet-stream").send(lines.join("\r\n") + "\r\n");
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Jarvis ${VERSION} ready: http://${lanIp()}:${PORT}`);
  startRelay();
  sites().catch(() => {});
});
