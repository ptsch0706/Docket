// Docket widget for Scriptable. View only: it shows your family's calendar and can't change it.
// Docket adds the private code below when you tap Copy Widget Script. Don't share this script.
const CODE = "PASTE_CODE", SERVICE = "https://docket-push.phil-crumb.workers.dev", APP = "https://ptsch0706.github.io/Docket/";

const C = (light, dark) => Color.dynamic(new Color(light), new Color(dark));
const INK = C("#17312e", "#e6efed"), SOFT = C("#5a6d6a", "#9db0ac"), TINT = C("#17695f", "#5cc4b3"), PAPER = C("#ffffff", "#15201e"), ALL = C("#17312e", "#8fa5a1");
const p2 = n => String(n).padStart(2, "0"), ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const now = new Date(), today = ymd(now), clock = `${p2(now.getHours())}:${p2(now.getMinutes())}`;
const day = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d, 12); };
const name = (s, long) => day(s).toLocaleDateString("en-US", { weekday: long ? "long" : "short" });
const time = t => { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}${m ? ":" + p2(m) : ""} ${h < 12 ? "AM" : "PM"}`; };

/* Get the calendar, or use the last copy when there's no connection */
const fm = FileManager.local(), file = fm.joinPath(fm.documentsDirectory(), "docket-widget.json");
async function load() {
  try {
    const r = new Request(SERVICE + "/board"); r.headers = { Authorization: "Bearer " + CODE }; r.timeoutInterval = 12;
    const d = await r.loadJSON(), code = r.response.statusCode;
    if (code === 401) { if (fm.fileExists(file)) fm.remove(file); return { off: true }; }
    if (code !== 200 || !Array.isArray(d.days)) throw new Error("No data");
    fm.writeString(file, JSON.stringify(d)); return d;
  } catch (e) { try { return JSON.parse(fm.readString(file)); } catch (x) { return null; } }
}
function text(to, s, size, color, bold, lines = 1) {
  const t = to.addText(s); t.font = bold ? Font.semiboldSystemFont(size) : Font.systemFont(size); t.textColor = color; t.lineLimit = lines; return t;
}
const left = (d, s) => ((d.days.find(x => x.d === s) || {}).ev || []).filter(e => s !== today || e.a || !e.e || e.e > clock);
const when = e => e.a ? "All Day" : e.s ? time(e.s) : "Until " + time(e.e);

function row(to, e, size) {
  const r = to.addStack(); r.centerAlignContent(); r.spacing = 7;
  const b = r.addStack(); b.size = new Size(4, size * 2.3); b.cornerRadius = 2; b.backgroundColor = e.c ? new Color(e.c) : ALL;
  const t = r.addStack(); t.layoutVertically(); text(t, e.t, size, INK, true); text(t, when(e), size - 2, SOFT); r.addSpacer();
}
function head(to, size) {
  const n = to.addText(String(now.getDate())); n.font = Font.boldRoundedSystemFont(size); n.textColor = INK;
  text(to, now.toLocaleDateString("en-US", { weekday: "long" }), 14, TINT, true);
}
/* Today's events, then the days after, for as many lines as fit */
function fill(to, d, max, size) {
  let n = 0; const list = d.days.filter(x => x.d >= today);
  for (const x of list) {
    const ev = left(d, x.d); if (!ev.length || n >= max) continue;
    if (x.d !== today) { if (n + 1 >= max && n) break; if (n) to.addSpacer(4); text(to, (x.d === ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)) ? "Tomorrow" : name(x.d, true)), size - 2, TINT, true); to.addSpacer(2); }
    for (const e of ev.slice(0, max - n)) { row(to, e, size); to.addSpacer(4); n++; }
  }
  if (!n) text(to, "No Events", size, SOFT);
}
function build(d, family) {
  const w = new ListWidget(), box = (family || "").startsWith("accessory"); w.url = APP;
  if (!box) { w.backgroundColor = PAPER; w.setPadding(14, 14, 12, 14); }
  const say = !d ? "Open Docket to update this widget." : d.off ? "This widget was turned off in Docket." : "";
  if (say) { text(w, "Docket", 15, INK, true); text(w, say, 13, SOFT, false, 4); return w; }
  const t = d.days.find(x => x.d === today) || {}, chores = t.ch || 0;
  if (box) {
    const x = d.days.filter(x => x.d >= today).flatMap(x => left(d, x.d).map(e => ({ ...e, d: x.d })))[0], at = x ? (x.d === today ? "" : name(x.d) + " ") + when(x) : "";
    if (family === "accessoryInline") { w.addText(x ? `${at} ${x.t}` : "No Events"); return w; }
    const a = w.addText(x ? x.t : "No Events"); a.font = Font.semiboldSystemFont(15); a.lineLimit = 2; if (x) { const b = w.addText(at); b.font = Font.systemFont(13); } return w;
  }
  if (family === "small") {
    const h = w.addStack(); h.bottomAlignContent(); h.spacing = 6; const n = h.addText(String(now.getDate())); n.font = Font.boldRoundedSystemFont(30); n.textColor = INK; text(h, name(today), 14, TINT, true);
    w.addSpacer(6); fill(w, d, 2, 13); w.addSpacer(); return w;
  }
  const s = w.addStack(); s.spacing = 14; const a = s.addStack(); a.layoutVertically(); a.size = new Size(92, 0); head(a, 46); a.addSpacer();
  if (t.m) { text(a, "Dinner", 11, SOFT); text(a, t.m, 13, INK, true, 2); }
  if (chores) { a.addSpacer(3); text(a, `${chores} chore${chores === 1 ? "" : "s"} left`, 12, SOFT); }
  const b = s.addStack(); b.layoutVertically(); fill(b, d, family === "large" || family === "extraLarge" ? 7 : 3, 13); b.addSpacer(); return w;
}
const data = await load(), size = config.widgetFamily || "medium", widget = build(data, size);
widget.refreshAfterDate = new Date(Date.now() + 15 * 60000);
if (config.runsInWidget || config.runsInAccessoryWidget) Script.setWidget(widget); else await widget.presentMedium();
Script.complete();
