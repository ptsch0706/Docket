// docket-push (for Docket 0.5): sends Docket's alerts and summaries, and reads recipe pages and
// calendar links for the app. Runs on Cloudflare Workers.
//
// Setup needs two things in the Cloudflare dashboard:
//   1. A D1 database connected to this Worker with the name DB
//   2. A Cron Trigger of  * * * * *  (every minute)
// The tables and notification keys are created automatically.
// Open the Worker's address in a browser to see whether both are working.

const PROJECT = "docket-c27ef";                  // your Firebase project (not a secret)
const SITE = "https://ptsch0706.github.io";      // only Docket's site may call this
const APP = SITE + "/Docket/";
const LATE = 30 * 60000;                         // skip alerts more than 30 minutes late
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

/* ---------- Database ---------- */
let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, family TEXT NOT NULL, uid TEXT NOT NULL, shared INTEGER NOT NULL, sub TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS alerts (family TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (family, id))"),
    db.prepare("CREATE INDEX IF NOT EXISTS alerts_at ON alerts (at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY, family TEXT NOT NULL, uid TEXT NOT NULL)"),
  ]);
  ready = true;
}
const getKv = async (db, k) => (await db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first())?.v;

/* ---------- Web Push (the standard Apple uses for Home Screen apps) ---------- */
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const join = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };

async function keys(db) {
  let v = await getKv(db, "vapid");
  if (!v) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const made = { pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)), jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) };
    await db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(made)).run();
    v = await getKv(db, "vapid");
  }
  return JSON.parse(v);
}
async function hkdf(salt, ikm, info, length) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, length * 8));
}
async function encrypt(sub, text) {
  const theirs = unb64(sub.keys.p256dh), auth = unb64(sub.keys.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const mine = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const pub = await crypto.subtle.importKey("raw", theirs, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, pair.privateKey, 256));
  const ikm = await hkdf(auth, secret, join(enc.encode("WebPush: info\0"), theirs, mine), 32);
  const key = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, 65]), mine, body);
}
async function pass(vapid, origin, cache) {
  if (cache[origin]) return cache[origin];
  const part = o => b64(enc.encode(JSON.stringify(o)));
  const text = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP });
  const k = await crypto.subtle.importKey("jwk", vapid.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, enc.encode(text));
  return cache[origin] = `vapid t=${text}.${b64(sig)}, k=${vapid.pub}`;
}
function goodSub(sub) {
  try { const u = new URL(sub.endpoint); return u.protocol === "https:" && PUSH_HOSTS.some(h => h.test(u.hostname)) && unb64(sub.keys.p256dh).length === 65 && unb64(sub.keys.auth).length === 16; }
  catch { return false; }
}
async function send(db, vapid, device, note, cache = {}) {
  const sub = JSON.parse(device.sub);
  const res = await fetch(sub.endpoint, {
    method: "POST", body: await encrypt(sub, JSON.stringify(note)),
    headers: { Authorization: await pass(vapid, new URL(sub.endpoint).origin, cache), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "3600", Urgency: "high" },
  });
  if (res.status === 404 || res.status === 410) await db.prepare("DELETE FROM devices WHERE id = ?").bind(device.id).run(); // alerts were turned off on that phone
  if (!res.ok) console.log("Push refused", res.status, await res.text());
  return res.status;
}

/* ---------- Who is asking? ----------
   The app sends the person's Firebase sign-in. We ask Firestore for their family
   with it. Your database rules only allow that for members, so they do the checking. */
async function member(request, family) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!token || !/^[a-z0-9]{10,40}$/.test(family || "")) return null;
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/families/${family}?mask.fieldPaths=name`, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  try { const p = JSON.parse(new TextDecoder().decode(unb64(token.split(".")[1]))); return p.user_id || p.sub || null; } catch { return null; }
}

/* ---------- Requests from the app ---------- */
const cors = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Max-Age": "86400", Vary: "Origin" };
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
const short = (s, n) => String(s ?? "").slice(0, n);

async function status(env) {
  const lines = ["docket-push", ""];
  if (!env.DB) lines.push("Database: NOT CONNECTED. Add a D1 binding named DB.");
  else {
    try {
      await setup(env.DB); await keys(env.DB); lines.push("Database: connected");
      const t = Number(await getKv(env.DB, "tick")), ago = Math.round((Date.now() - t) / 1000);
      lines.push(!t ? "Timer: hasn't run yet. Add the Cron Trigger, then allow up to 15 minutes." : ago < 180 ? `Timer: running (last ran ${ago} seconds ago)` : `Timer: STOPPED (last ran ${Math.round(ago / 60)} minutes ago)`);
      const d = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices").first(), a = await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts").first();
      lines.push(`Devices with alerts on: ${d.n}`, `Alerts waiting: ${a.n}`);
    } catch (e) { lines.push("Database: ERROR. " + e.message); }
  }
  return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

// School lunch menus, in case the school's site doesn't answer the app directly
async function lunch(q) {
  const school = q.get("school"), date = q.get("date") || "";
  if (!["elementary-schools", "k-8-schools", "middle-schools", "high-schools"].includes(school) || !/^\d{4}-\d\d-\d\d$/.test(date)) return reply({ error: "Bad request" }, 400);
  const res = await fetch(`https://sdhc.api.nutrislice.com/menu/api/weeks/digest/school/${school}/menu-type/lunch-2/date/${date.replace(/-/g, "/")}?format=json`, { cf: { cacheTtl: 21600, cacheEverything: true } });
  return res.ok ? reply(await res.json()) : reply({ error: "The school menu isn't available." }, 502);
}

/* ---------- Home Screen widget ----------
   A widget can't sign in, so it uses a long random code. Only a scrambled copy is kept here,
   and the code can only read the short list of days the app sends. */
const scramble = async code => b64(await crypto.subtle.digest("SHA-256", enc.encode("docket-widget:" + code)));
async function board(request, db) {
  const code = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  const w = /^[\w-]{32}$/.test(code) && await db.prepare("SELECT family FROM widgets WHERE id = ?").bind(await scramble(code)).first();
  if (!w) return reply({ error: "This widget was turned off." }, 401);
  const v = await getKv(db, "board:" + w.family); return v ? reply(JSON.parse(v)) : reply({ error: "Nothing yet" }, 404);
}

/* ---------- Reading a web page for the app ----------
   Browsers don't let one website read another, so the app asks this Worker.
   Only signed-in family members can use it, and only for ordinary public addresses. */
class Refused extends Error {}
function publicLink(text) {
  let u; try { u = new URL(String(text || "").trim().replace(/^(webcal|http):/i, "https:")); } catch { throw new Refused("Enter a link that starts with https://"); }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port || u.username || u.password || !/\.[a-z][a-z0-9-]+$/.test(h) || /\.(local|internal|localhost|test|arpa|workers\.dev)$/.test(h)) throw new Refused("That link can't be used.");
  return u.href;
}
async function read(link, max, accept) {
  let res;
  try {
    let url = publicLink(link);
    for (let i = 0; ; i++) {
      res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(12000), headers: { Accept: accept, "Accept-Language": "en-US,en", "User-Agent": "Mozilla/5.0 (compatible; Docket/0.4; +" + APP + ")" } });
      const to = res.status >= 300 && res.status < 400 && res.headers.get("Location"); if (!to) break;
      if (i >= 5) throw new Refused("That website couldn't be opened."); url = publicLink(new URL(to, url).href);
    }
  } catch (e) { if (e instanceof Refused) throw e; throw new Refused("That website couldn't be opened. Check the link and try again."); }
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new Refused("That website doesn't let other apps read it.");
  if (!res.ok || !res.body) throw new Refused("That page couldn't be found. Check the link and try again.");
  const reader = res.body.getReader(), parts = []; let n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > max) { reader.cancel().catch(() => {}); throw new Refused("That page is too large."); } parts.push(value); }
  return new TextDecoder().decode(join(...parts));
}

/* Most recipe sites include a hidden, standard copy of the recipe for search engines. This reads that. */
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", deg: "°", frac12: "½", frac14: "¼", frac34: "¾", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", eacute: "é", egrave: "è", ntilde: "ñ", ccedil: "ç", times: "×", hellip: "…" };
const entity = s => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|\w{2,8});/gi, (m, e) => { if (e[0] !== "#") return NAMED[e] ?? m; const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : " "; });
const plain = s => entity(entity(String(s ?? "")).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const isType = (x, t) => [].concat(x?.["@type"] || []).some(v => String(v).toLowerCase().replace(/^https?:\/\/schema\.org\//, "") === t);
function findRecipe(x, deep = 0) {
  if (!x || typeof x !== "object" || deep > 6) return null;
  if (isType(x, "recipe") && (x.recipeIngredient || x.ingredients || x.recipeInstructions)) return x;
  for (const v of Array.isArray(x) ? x : [x["@graph"], x.mainEntity, x.mainEntityOfPage, x.itemListElement, x.item]) { const hit = findRecipe(v, deep + 1); if (hit) return hit; }
  return null;
}
function directions(x, deep = 0) {
  if (!x || deep > 4) return [];
  if (typeof x === "string") return entity(x).split(/<\/(?:p|li|div)>|<br\s*\/?>|\r?\n/i).map(plain).filter(Boolean);
  if (Array.isArray(x)) return x.flatMap(v => directions(v, deep + 1));
  if (isType(x, "howtosection")) { const name = plain(x.name).replace(/:$/, ""), inner = directions(x.itemListElement || x.steps, deep + 1); return name && inner.length ? [name + ":", ...inner] : inner; }
  if (x.text) return directions(x.text, deep + 1);
  return x.itemListElement ? directions(x.itemListElement, deep + 1) : x.name ? [plain(x.name)] : [];
}
function recipeFrom(html) {
  for (const [, body] of html.matchAll(/<script[^>]*type\s*=\s*["']?application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let d; const text = body.replace(/^\s*<!--|-->\s*$/g, "").replace(/^\s*\/?\/?\s*<!\[CDATA\[|\/?\/?\s*\]\]>\s*$/g, "");
    try { d = JSON.parse(text); } catch { try { d = JSON.parse(text.replace(/[\u0000-\u001f]+/g, " ")); } catch { continue; } }
    const x = findRecipe(d); if (!x) continue;
    const items = [].concat(x.recipeIngredient || x.ingredients || []).flatMap(v => String(v ?? "").split("\n")).map(plain).filter(Boolean).slice(0, 80);
    const steps = directions(x.recipeInstructions).slice(0, 60).map(v => short(v, 1500));
    if (items.length || steps.length) return { title: short(plain(x.name), 100), items: items.map(v => short(v, 200)), steps, serves: short(plain([].concat(x.recipeYield || [])[0]), 40) };
  }
  throw new Refused("This page doesn't share its recipe in a form Docket can read. Copy the ingredients instead.");
}

async function handle(request, env) {
  const path = new URL(request.url).pathname;
  if (request.method === "OPTIONS") return new Response(null, { headers: cors });
  if (request.method === "GET" && path === "/") return status(env);
  if (request.method === "GET" && path === "/lunch") return lunch(new URL(request.url).searchParams);
  if (!env.DB) return reply({ error: "The database isn't connected." }, 503);
  const db = env.DB; await setup(db);
  if (request.method === "GET" && path === "/key") return reply({ key: (await keys(db)).pub, news: 1 });
  if (request.method === "GET" && path === "/board") return board(request, db);
  if (request.method !== "POST") return reply({ error: "Not found" }, 404);

  const text = await request.text(); if (text.length > 300000) return reply({ error: "Too large" }, 413);
  let b; try { b = JSON.parse(text); } catch { return reply({ error: "Bad request" }, 400); }
  const uid = await member(request, b?.family);
  if (!uid) return reply({ error: "Docket couldn't confirm your sign-in." }, 403);
  const id = short(b.device, 40);

  if (path === "/recipe" || path === "/calendar") {
    try {
      if (path === "/recipe") return reply(recipeFrom(await read(b.url, 6000000, "text/html,application/xhtml+xml")));
      const text = await read(b.url, 3000000, "text/calendar,*/*");
      if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) throw new Refused("That link isn't a calendar. Copy the calendar's subscribe or download link.");
      return reply({ text });
    } catch (e) { if (e instanceof Refused) return reply({ error: e.message }, 422); throw e; }
  }

  if (path === "/device") {
    if (!id || !goodSub(b.sub)) return reply({ error: "This device's notification address isn't supported." }, 400);
    await db.prepare("INSERT INTO devices (id, family, uid, shared, sub, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET family = excluded.family, uid = excluded.uid, shared = excluded.shared, sub = excluded.sub, at = excluded.at")
      .bind(id, b.family, uid, b.shared ? 1 : 0, JSON.stringify({ endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } }), Date.now()).run();
    return reply({ ok: true });
  }
  if (path === "/device/off") {
    await db.prepare("DELETE FROM devices WHERE id = ? AND family = ?").bind(id, b.family).run();
    return reply({ ok: true });
  }
  if (path === "/widget") {
    const code = b64(crypto.getRandomValues(new Uint8Array(24)));
    await db.prepare("INSERT INTO widgets (id, family, uid) VALUES (?, ?, ?)").bind(await scramble(code), b.family, uid).run();
    await db.prepare("DELETE FROM widgets WHERE uid = ? AND rowid NOT IN (SELECT rowid FROM widgets WHERE uid = ? ORDER BY rowid DESC LIMIT 5)").bind(uid, uid).run();
    return reply({ code });
  }
  if (path === "/widget/off") {
    await db.prepare("DELETE FROM widgets WHERE family = ? AND uid = ?").bind(b.family, uid).run();
    const { n } = await db.prepare("SELECT COUNT(*) AS n FROM widgets WHERE family = ?").bind(b.family).first();
    if (!n) await db.prepare("DELETE FROM kv WHERE k = ?").bind("board:" + b.family).run();
    return reply({ left: n });
  }
  if (path === "/forget") { // someone left the family: stop their alerts and widgets
    const gone = short(b.uid, 128); if (!gone) return reply({ error: "Bad request" }, 400);
    await db.batch(["devices", "widgets"].map(t => db.prepare(`DELETE FROM ${t} WHERE family = ? AND uid = ?`).bind(b.family, gone)));
    return reply({ ok: true });
  }
  if (path === "/test") {
    const d = await db.prepare("SELECT * FROM devices WHERE id = ? AND family = ?").bind(id, b.family).first();
    if (!d) return reply({ error: "This device isn't registered. Turn notifications off, then on again." }, 404);
    const code = await send(db, await keys(db), d, { title: "Notifications Are On", body: "You'll get alerts on this device.", tag: "test" });
    return code < 300 ? reply({ ok: true }) : reply({ error: `The test couldn't be delivered. Turn notifications off, then on again.` }, 502);
  }
  if (path === "/news") { // someone added or changed something: tell the others now
    const who = Array.isArray(b.who) ? b.who.map(String).slice(0, 30) : [], kind = ["events", "chores", "meals", "items", "notes"].includes(b.kind) ? b.kind : "events";
    if (!b.title || !who.length) return reply({ error: "Bad request" }, 400);
    await db.prepare("INSERT INTO alerts (family, id, at, data) VALUES (?, ?, ?, ?)").bind(b.family, `go-${kind}_${crypto.randomUUID()}`, Date.now(),
      JSON.stringify({ title: short(b.title, 150), body: short(b.body, 700), date: short(b.date, 10), who, own: 1, week: 0 })).run();
    await sendDue(db);
    return reply({ ok: true });
  }
  if (path === "/schedule") {
    const now = Date.now();
    const rows = (Array.isArray(b.alerts) ? b.alerts : []).filter(a => a && a.id && Number.isFinite(a.at) && a.at > now).slice(0, 500)
      .map(a => ({ id: short(a.id, 80), at: Math.round(a.at), data: { title: short(a.title, 150), body: short(a.body, 700), date: short(a.date, 10), who: Array.isArray(a.who) ? a.who.map(String).slice(0, 30) : null, own: a.own ? 1 : 0, week: a.week ? 1 : 0 } }));
    // Replace what's coming up. Anything already due is left for the timer to send.
    await db.batch([
      db.prepare("DELETE FROM alerts WHERE family = ? AND at > ?").bind(b.family, now),
      db.prepare("INSERT OR REPLACE INTO alerts (family, id, at, data) SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.at'), json_extract(value, '$.data') FROM json_each(?)").bind(b.family, JSON.stringify(rows)),
    ]);
    if (Array.isArray(b.board?.days) && await db.prepare("SELECT 1 AS x FROM widgets WHERE family = ?").bind(b.family).first()) {
      const v = JSON.stringify({ at: now, days: b.board.days.slice(0, 14) });
      if (v.length < 60000) await db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind("board:" + b.family, v).run();
    }
    return reply({ ok: true, waiting: rows.length });
  }
  return reply({ error: "Not found" }, 404);
}

/* ---------- Every minute: send what's due ---------- */
async function tick(env) {
  const db = env.DB; await setup(db);
  const now = Date.now();
  await db.prepare("INSERT INTO kv (k, v) VALUES ('tick', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(String(now)).run();
  await db.prepare("DELETE FROM alerts WHERE at < ?").bind(now - LATE).run();
  await sendDue(db);
}
async function sendDue(db) {
  const now = Date.now();
  // Taken off the list as they're read, so nobody is alerted twice
  const due = (await db.prepare("DELETE FROM alerts WHERE rowid IN (SELECT rowid FROM alerts WHERE at <= ? ORDER BY at LIMIT 10) RETURNING *").bind(now).all()).results;
  if (!due.length) return;
  const vapid = await keys(db), cache = {};
  for (const a of due) {
    const n = JSON.parse(a.data), all = (await db.prepare("SELECT * FROM devices WHERE family = ?").bind(a.family).all()).results;
    // Named people, plus any shared iPad. No names means everyone. Summaries go only to the person who asked.
    const to = all.filter(d => n.own ? !d.shared && n.who?.includes(d.uid) : d.shared || !n.who || n.who.includes(d.uid));
    await Promise.all(to.map(d => send(db, vapid, d, { title: n.title, body: n.body, date: n.date, week: n.week, tag: a.id }, cache).catch(e => console.log("Push failed", e.message))));
  }
}

export default {
  async fetch(request, env) { try { return await handle(request, env); } catch (e) { console.log(e.stack); return reply({ error: "Something went wrong in docket-push." }, 500); } },
  async scheduled(event, env) {
    const until = Date.now() + 50000; await tick(env);
    // Cloudflare's timer runs once a minute. Look again every few seconds so kitchen timers aren't a minute late.
    while (event.scheduledTime && Date.now() < until) {
      const next = (await env.DB.prepare("SELECT MIN(at) AS at FROM alerts").first())?.at ?? Infinity;
      await new Promise(r => setTimeout(r, Math.max(250, Math.min(10000, next - Date.now(), until - Date.now()))));
      await sendDue(env.DB);
    }
  },
};
