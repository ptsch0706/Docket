// Works out when reminders are due. No Firebase in here, so it is easy to test.
// startsOn() must match the function of the same name in index.html.
const p2 = n => String(n).padStart(2, "0");
const utc = s => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (s, n) => { const d = utc(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diff = (a, b) => Math.round((utc(b) - utc(a)) / 864e5);
const dow = s => utc(s).getUTCDay();

function startsOn(ev, s) {
  if (s < ev.date) return false;
  const r = ev.repeat;
  if (!r) return s === ev.date;
  if (r.until && s > r.until) return false;
  if ((ev.except || []).includes(s)) return false;
  const n = r.every || 1;
  if (r.freq === "daily") return diff(ev.date, s) % n === 0;
  if (r.freq === "weekly") {
    const wk = x => addDays(x, -dow(x));
    return (r.days && r.days.length ? r.days : [dow(ev.date)]).includes(dow(s)) && (diff(wk(ev.date), wk(s)) / 7) % n === 0;
  }
  if (r.freq === "monthly") return utc(ev.date).getUTCDate() === utc(s).getUTCDate();
  if (r.freq === "yearly") return s.slice(5) === ev.date.slice(5);
  return false;
}

// Family clock time -> exact moment, including daylight saving
function wall(ms, tz) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const o = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, time: `${o.hour}:${o.minute}` };
}
function toMoment(date, time, tz) {
  const [h, m] = time.split(":").map(Number), want = utc(date).getTime() + (h * 60 + m) * 60000;
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const w = wall(guess, tz), [a, b] = w.time.split(":").map(Number), off = want - (utc(w.date).getTime() + (a * 60 + b) * 60000);
    if (!off) break;
    guess += off;
  }
  return guess;
}

const wants = ev => !!ev && typeof ev.remind === "number" && Number.isFinite(ev.remind) && /^\d{4}-\d\d-\d\d$/.test(ev.date || "");

// The first reminder strictly after a moment: { at, start } or null
function nextReminder(ev, tz, after) {
  if (!wants(ev)) return null;
  const time = ev.allDay ? "00:00" : ev.start || "00:00", at = s => toMoment(s, time, tz) - ev.remind * 60000;
  if (!ev.repeat) { const t = at(ev.date); return t > after ? { at: t, start: ev.date } : null; }
  let s = addDays(wall(after, tz).date, -2);
  if (s < ev.date) s = ev.date;
  for (let i = 0; i < 3000; i++, s = addDays(s, 1)) {
    if (ev.repeat.until && s > ev.repeat.until) return null;
    if (startsOn(ev, s)) { const t = at(s); if (t > after) return { at: t, start: s }; }
  }
  return null;
}

function message(ev, start, tz, now) {
  const today = wall(now, tz).date, n = diff(today, start);
  const day = n === 0 ? "Today" : n === 1 ? "Tomorrow" : utc(start).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
  const [h, m] = (ev.start || "00:00").split(":").map(Number);
  const when = ev.allDay ? day : `${day} at ${h % 12 || 12}${m ? ":" + p2(m) : ""} ${h < 12 ? "AM" : "PM"}`;
  return { title: ev.title || "Event", body: when + (ev.location ? ", " + ev.location : "") };
}

// Whose phones should get it: the people on the event, or everyone
function audience(ev, family) {
  const people = family.people || {}, all = Object.keys(family.members || {});
  const named = (ev.people || []).filter(id => people[id]);
  return named.length ? named.map(id => people[id].uid).filter(Boolean) : all;
}
module.exports = { startsOn, toMoment, nextReminder, message, audience, wants };
