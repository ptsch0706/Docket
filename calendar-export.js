// Calendar Export: copies a calendar from your iPhone so you can paste it into Docket.
// Only READS your calendar. Leaves out notes.
const CALENDAR = "Shared";
const DAYS_BACK = 30, DAYS_AHEAD = 365;

const pad = n => String(n).padStart(2, "0");
const day = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const time = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const box = new Alert();
box.addAction("OK");

const calendars = (await Calendar.forEvents()).filter(c => c.title === CALENDAR);
if (!calendars.length) {
  box.title = "Nothing copied";
  box.message = `No calendar named "${CALENDAR}" was found. Check the name in Apple Calendar, then copy the script from Docket again.`;
} else {
  const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - DAYS_BACK);
  const to = new Date(); to.setHours(23, 59, 59, 0); to.setDate(to.getDate() + DAYS_AHEAD);
  const found = await CalendarEvent.between(from, to, calendars);
  const events = found.map(e => ({
    id: e.identifier, title: e.title || "(No title)", location: e.location || "", allDay: !!e.isAllDay,
    date: day(e.startDate), endDate: day(e.endDate), start: time(e.startDate), end: time(e.endDate),
  }));
  Pasteboard.copy(JSON.stringify({ app: "family-calendar", v: 1, to: day(to), events }));
  box.title = "Events copied";
  box.message = `${events.length} dates copied. Go back to Docket and paste them under Your Events, then tap Import.`;
}
await box.present();
Script.complete();
