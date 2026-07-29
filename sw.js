// Service worker for offline support.
// - Page loads (navigations): network-first so updates always arrive; cached shell when offline.
// - Assets: cache-first (they carry ?v= version stamps), refreshed in the background.
const CACHE = 'calendar-app-v8';
const ASSETS = ['./', './index.html', './styles.css?v=10', './photo.css?v=10', './app.js?v=10', './editor.js?v=10', './photo.js?v=10', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* ============ closed-app reminders (Periodic Background Sync) ============
   The page mirrors calendar state into IndexedDB ('calendar-sync' → 'kv'),
   so this worker can check for upcoming items when Android wakes it — even
   with the app closed. Date/recurrence helpers below are a compact copy of
   app.js's — keep them in sync when recurrence logic changes. */
const KV_DB = 'calendar-sync', KV_STORE = 'kv';
function kvOpen(){
  return new Promise((res, rej) => {
    const r = indexedDB.open(KV_DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(KV_STORE); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function kvGet(k){
  return kvOpen().then(db => new Promise((res, rej) => {
    const r = db.transaction(KV_STORE).objectStore(KV_STORE).get(k);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
function kvSet(k, v){
  return kvOpen().then(db => new Promise((res, rej) => {
    const t = db.transaction(KV_STORE, 'readwrite');
    t.objectStore(KV_STORE).put(v, k);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  }));
}

const pad = n => String(n).padStart(2, '0');
function toKey(d){ return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
function fromKey(k){ const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(d, n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }
function startOfWeek(d){ return addDays(d, -d.getDay()); }
function daysBetween(a, b){
  const a0 = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const b0 = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((b0 - a0) / 864e5);
}
function toMin(t){ const [h, m] = t.split(':').map(Number); return h * 60 + m; }
function fmtTime(t){
  let [h, m] = t.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return m ? `${h}:${pad(m)} ${ap}` : `${h} ${ap}`;
}
function nthOfMonth(d){ return Math.ceil(d.getDate() / 7); }
function isLastWeekdayOfMonth(d){
  const dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return d.getDate() > dim - 7;
}
function matchesMonthDay(r, start, d){
  if(r.mode === 'weekday'){
    if(d.getDay() !== r.weekday) return false;
    return r.nth === -1 ? isLastWeekdayOfMonth(d) : nthOfMonth(d) === r.nth;
  }
  return d.getDate() === start.getDate();
}
function occursOn(item, key){
  if(!item.date) return false;
  if(!item.recur) return item.date === key;
  const start = fromKey(item.date), d = fromKey(key);
  if(d < start) return false;
  if(item.recur.until && key > item.recur.until) return false;
  const iv = Math.max(1, item.recur.interval | 0);
  switch(item.recur.freq){
    case 'day': return daysBetween(start, d) % iv === 0;
    case 'week': {
      const wd = (item.recur.weekdays && item.recur.weekdays.length) ? item.recur.weekdays : [start.getDay()];
      if(!wd.includes(d.getDay())) return false;
      return Math.floor(daysBetween(startOfWeek(start), d) / 7) % iv === 0;
    }
    case 'month': {
      const months = (d.getFullYear() - start.getFullYear()) * 12 + (d.getMonth() - start.getMonth());
      if(months % iv !== 0) return false;
      return matchesMonthDay(item.recur, start, d);
    }
    case 'year':
      if((d.getFullYear() - start.getFullYear()) % iv !== 0) return false;
      if(d.getMonth() !== start.getMonth()) return false;
      return matchesMonthDay(item.recur, start, d);
  }
  return false;
}
function taskDoneOn(t, key){ return t.recur ? !!(t.completions && t.completions[key]) : !!t.done; }

async function dueReminders(windowMin){
  const state = await kvGet('state').catch(() => null);
  if(!state) return [];
  const now = new Date();
  const key = toKey(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const notified = (await kvGet('notified').catch(() => null)) || {};
  const due = [];
  const consider = (item, timeStr, kind) => {
    if(!timeStr) return;
    const lead = toMin(timeStr) - nowMin;
    if(lead <= 0 || lead > windowMin) return;
    const nk = `${item.id}:${key}`;
    if(notified[nk]) return;
    due.push({ nk, title: item.title, body: `${kind === 'event' ? 'Starts' : 'Due'} at ${fmtTime(timeStr)} — in ${lead} min` });
  };
  (state.events || []).forEach(ev => { if(occursOn(ev, key)) consider(ev, ev.start, 'event'); });
  (state.tasks || []).forEach(t => { if(t.date && occursOn(t, key) && !taskDoneOn(t, key)) consider(t, t.time, 'task'); });
  return due;
}

async function fireReminders(windowMin){
  const due = await dueReminders(windowMin);
  if(!due.length) return;
  const notified = (await kvGet('notified').catch(() => null)) || {};
  for(const d of due){
    try {
      await self.registration.showNotification(d.title, { body: d.body, tag: d.nk, icon: 'icon-192.png', badge: 'icon-192.png' });
      notified[d.nk] = Date.now();
    } catch(e){}
  }
  const cutoff = Date.now() - 2 * 86400000;
  Object.keys(notified).forEach(k => { if(notified[k] < cutoff) delete notified[k]; });
  await kvSet('notified', notified).catch(() => {});
}

// Android wakes installed PWAs for this a few times a day; use a wide window
// (2 h) since the next wake-up may be hours away.
self.addEventListener('periodicsync', e => {
  if(e.tag === 'calendar-reminders') e.waitUntil(fireReminders(120));
});

// Dry-run hook so the page (and tests) can ask what would fire right now.
self.addEventListener('message', e => {
  const d = e.data || {};
  if(d.type === 'due-reminders'){
    e.waitUntil(dueReminders(d.windowMin || 30).then(due => {
      if(e.source) e.source.postMessage({ type: 'due-reminders', due });
    }));
  }
});

// Tapping a notification opens (or focuses) the app.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for(const c of list){ if('focus' in c) return c.focus(); }
      return clients.openWindow('./');
    })
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if(req.method !== 'GET' || !req.url.startsWith(self.location.origin)) return;

  if(req.mode === 'navigate'){
    e.respondWith(fetch(req).catch(() => caches.match('./index.html')));
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const fresh = fetch(req).then(res => {
        if(res.ok){
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => null);
      return hit || fresh.then(res => res || caches.match(req, { ignoreSearch: true }));
    })
  );
});
