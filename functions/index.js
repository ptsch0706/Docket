// Docket reminders: sends notifications to the family's phones before events.
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const webpush = require("web-push");
const { nextReminder, message, audience, wants } = require("./logic");

initializeApp();
// maxInstances keeps costs small even if something goes wrong
setGlobalOptions({ region: "us-east1", maxInstances: 2, memory: "256MiB", timeoutSeconds: 60 });
const db = getFirestore();
const SITE = "https://ptsch0706.github.io/Docket/";
const LATE = 30 * 60000; // skip reminders more than 30 minutes late
const tzOf = family => family.tz || "America/New_York";

// Notification keys are made once and kept where the app can't read them.
// Only the public half is shared with each family.
let keys = null, shared = 0;
async function ready() {
  if (!keys) {
    const ref = db.doc("server/push");
    keys = await db.runTransaction(async tx => {
      const d = await tx.get(ref);
      if (d.exists) return d.data();
      const k = webpush.generateVAPIDKeys();
      tx.set(ref, k);
      return k;
    });
    webpush.setVapidDetails(SITE, keys.publicKey, keys.privateKey);
  }
  if (Date.now() - shared > 3600000) {
    for (const f of (await db.collection("families").get()).docs) if (f.data().pushKey !== keys.publicKey) await f.ref.update({ pushKey: keys.publicKey });
    shared = Date.now();
  }
}

async function send(devices, note) {
  await Promise.all(devices.map(async d => {
    const sub = d.data().sub;
    if (!sub || !/^https:\/\//.test(sub.endpoint || "")) return;
    try { await webpush.sendNotification(sub, JSON.stringify(note), { TTL: 3600, urgency: "high" }); }
    catch (e) {
      console.error("Push failed", e.statusCode, e.body || e.message);
      if (e.statusCode === 404 || e.statusCode === 410) await d.ref.delete(); // that phone turned notifications off
    }
  }));
}

// When an event changes, note when its next reminder is due
exports.eventChanged = onDocumentWritten("families/{f}/events/{e}", async event => {
  if (!wants(event.data.before.data()) && !wants(event.data.after.data())) return;
  const { f, e } = event.params, ref = db.doc(`reminders/${f}_${e}`);
  const [fam, ev] = await db.getAll(db.doc(`families/${f}`), db.doc(`families/${f}/events/${e}`));
  const next = fam.exists && ev.exists ? nextReminder(ev.data(), tzOf(fam.data()), Date.now()) : null;
  if (next) await ref.set({ family: f, event: e, at: Timestamp.fromMillis(next.at), start: next.start });
  else await ref.delete();
});

// "Send a test" in the app
exports.deviceChanged = onDocumentWritten("families/{f}/devices/{d}", async event => {
  const a = event.data.after.data(), b = event.data.before.data();
  if (!a || !a.test || a.test === (b && b.test)) return;
  await ready();
  await send([event.data.after], { title: "Docket", body: "Reminders are working on this device.", tag: "test" });
});

// Every minute: send whatever is due
exports.sendReminders = onSchedule({ schedule: "every 1 minutes", maxInstances: 1 }, async () => {
  await ready();
  const now = Date.now();
  const due = await db.collection("reminders").where("at", "<=", Timestamp.fromMillis(now)).limit(100).get();
  for (const r of due.docs) {
    try {
      // Move the reminder on before sending, so nobody is reminded twice
      const job = await db.runTransaction(async tx => {
        const d = await tx.get(r.ref);
        if (!d.exists || d.data().at.toMillis() > now) return null;
        const { family, event, at, start } = d.data();
        const [fam, ev] = await tx.getAll(db.doc(`families/${family}`), db.doc(`families/${family}/events/${event}`));
        if (!fam.exists || !ev.exists) { tx.delete(r.ref); return null; }
        const tz = tzOf(fam.data()), next = nextReminder(ev.data(), tz, now);
        next ? tx.set(r.ref, { family, event, at: Timestamp.fromMillis(next.at), start: next.start }) : tx.delete(r.ref);
        // Make sure the event wasn't moved or removed a moment ago
        const still = nextReminder(ev.data(), tz, at.toMillis() - 1);
        if (!still || still.at !== at.toMillis() || now - at.toMillis() > LATE) return null;
        return { family, fam: fam.data(), ev: ev.data(), start, tz, tag: `${event}_${start}` };
      });
      if (!job) continue;
      const who = new Set(audience(job.ev, job.fam));
      const devices = (await db.collection(`families/${job.family}/devices`).get()).docs.filter(d => d.data().shared || who.has(d.data().uid)); // a shared iPad hears about everyone
      await send(devices, { ...message(job.ev, job.start, job.tz, now), tag: job.tag, date: job.start });
    } catch (e) { console.error("Reminder failed", r.id, e); }
  }
});
