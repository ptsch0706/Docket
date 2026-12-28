// Docket's background helper: shows reminders, and lets the app open without internet.
const CACHE = "docket-v27", SHELL = ["./", "index.html", "config.js", "icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith("docket-") && x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  // Firebase's code files never change for a given version, so the saved copy is fine
  if (u.hostname === "www.gstatic.com" && u.pathname.startsWith("/firebasejs/")) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then(x => x.put(e.request, c))); } return r; })));
  } else if (u.origin === location.origin && u.href.startsWith(self.registration.scope)) {
    // Newest version when online, saved copy when not
    e.respondWith(fetch(e.request, { cache: "no-cache" }).then(r => { if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then(x => x.put(e.request, c))); } return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(hit => hit || (e.request.mode === "navigate" ? caches.match("index.html") : Response.error()))));
  }
});
self.addEventListener("push", e => {
  let n = {}; try { n = e.data.json(); } catch {}
  // iPhone adds "from Docket" under every title, so the title itself never says Docket
  if (n.tag === "test") { n.title = "Notifications Are On"; n.body = "You'll get alerts on this device."; }
  e.waitUntil(self.registration.showNotification(n.title || "Reminder", { body: n.body || "", icon: "icon.png", tag: n.tag, data: { date: n.date || "", week: n.week ? 1 : 0, go: /^go-([a-z]+)_/.exec(n.tag || "")?.[1] || "" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const date = e.notification.data?.date, week = e.notification.data?.week, go = e.notification.data?.go;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async all => {
    const w = all.find(c => c.url.startsWith(self.registration.scope));
    if (w) { await w.focus(); if (date) w.postMessage({ openDay: date, week }); else if (go) w.postMessage({ go }); }
    else await self.clients.openWindow(self.registration.scope + (date ? "#day=" + date + (week ? "&week" : "") : go ? "#go=" + go : ""));
  }));
});
