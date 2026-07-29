# Calendar

A zero-dependency calendar + task app. Plain HTML/CSS/JS — no build step, no install.

## Run it

Open `index.html` directly in any browser, **or** serve the folder:

```powershell
py -m http.server 5173 --directory calendar-app
# then open http://localhost:5173
```

Data is saved in the browser's localStorage (per browser, per origin).

## Features

- **Views** — Month, Week, and Day (week/day have a time grid with a "now" line; click an empty slot to create an event at that time).
- **Events** — date, start/end time, color, notes. Untimed events appear in the all-day row.
- **Tasks** — can be undated (they live in the sidebar Inbox), dated, or dated + timed (they appear on the calendar with a check circle). Undated tasks stay in the Inbox until completed, then move to the sidebar's **Completed** list stamped with the date they were finished; un-checking one there sends it back to the Inbox.
- **Repeats** — events and tasks can repeat daily, weekly, monthly, or yearly, with any interval (e.g. every 2 weeks), specific weekdays for weekly repeats, and an optional end date. Monthly and yearly repeats can be pinned to a position instead of a date — choose "a weekday of the month…" in the **On** dropdown and pick any week (1st/2nd/3rd/4th/last) and any weekday, e.g. "the 3rd Friday of every month", "the last Saturday every 2 months", "the 4th Thursday of November each year". A live summary line shows the rule in plain English as you build it. Repeating tasks are checked off per occurrence.
- **Photo tasks (SnapTask)** — any task can carry a snap-and-annotate photo. In the task editor, tap **📷 Add photo** to take or choose a picture, then mark it up (pen, highlighter, arrow, text labels, eraser; adjustable color and size; undo / clear). The annotated image attaches to the task, a 📷 badge appears on its calendar chip and sidebar row, and you can re-**Edit**, **Share** (native share sheet, with a download fallback), or **Remove** it from the task editor. Deleting the task removes its photo.
- **Photos** — any task or event can carry multiple snap-and-annotate photos (pen, highlighter, text, arrows). Thumbnails show in the editor; calendar chips get a 📷 badge (with a count when more than one). Photos live in the device's IndexedDB.
- **Reminders** — the 🔔 button in the header turns on notifications 30 minutes before any timed event or task. While the app is open they fire on time. When the installed app is closed, Android's Periodic Background Sync wakes the service worker a few times a day (frequency decided by Chrome, based on engagement) and it notifies about items starting in the next 2 hours — best-effort, since there's no push server. Tapping a notification opens the app.
- **Sharing** — open any task or event and tap **↗ Share** to send it by text message, email, or any app in the phone's share sheet: the details go as text (title, date/time, repeat rule, notes) and all attached photos go along as images. On desktop browsers without a share sheet, it opens an email draft and downloads the photos for attaching.
- Click any chip to edit or delete it. Click a day number to jump to that day.

## Files

- `index.html` — page structure, the editor modal, and the annotate overlay
- `styles.css` — styling (light + dark via `prefers-color-scheme`)
- `app.js` — state, localStorage persistence, recurrence engine (`occursOn`), and all three views
- `editor.js` — the SnapTask two-layer canvas annotation engine (shared with the standalone SnapTask app)
- `photo.js` — task photo storage (IndexedDB), the annotate overlay wiring, and the `PhotoAttach` API `app.js` hooks into
- `photo.css` — styles for the photo field and the annotate overlay

Photos are stored as image Blobs in IndexedDB (`calendar-photos`), keyed by task id, so the localStorage calendar state stays small.
