'use strict';

/* ============ helpers ============ */
const $ = s => document.querySelector(s);
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MONTHS_S = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const DOW1 = ['S','M','T','W','T','F','S'];
const HOUR_H = 48; // px per hour in the time grid

function toKey(d){ return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
function fromKey(k){ const [y,m,d] = k.split('-').map(Number); return new Date(y, m-1, d); }
function todayKey(){ return toKey(new Date()); }
function addDays(d, n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate()+n); return x; }
function startOfWeek(d){ return addDays(d, -d.getDay()); } // Sunday
function daysBetween(a, b){
  const a0 = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const b0 = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((b0 - a0) / 864e5);
}
function uid(){ return crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2); }
function toMin(t){ const [h, m] = t.split(':').map(Number); return h*60 + m; }
function minToTime(min){ return `${pad(Math.floor(min/60))}:${pad(min%60)}`; }
function fmtTime(t){
  if(!t) return '';
  let [h, m] = t.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return m ? `${h}:${pad(m)} ${ap}` : `${h} ${ap}`;
}
function fmtDateShort(k){ const d = fromKey(k); return `${MONTHS_S[d.getMonth()]} ${d.getDate()}`; }
function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

const EVENT_COLORS = ['#4f6df5','#e8590c','#0ca678','#d6336c','#7048e8','#f59f00','#1098ad'];

/* ============ state & storage ============ */
const STORE_KEY = 'calendar-app-v1';
const state = {
  events: [],  // {id,title,date,start,end,notes,color,recur}
  tasks: [],   // {id,title,date|null,time|null,notes,color,done,completions:{key:true},recur}
  view: 'month',
  cursor: todayKey(),
};

function load(){
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if(raw){
      const d = JSON.parse(raw);
      state.events = Array.isArray(d.events) ? d.events : [];
      state.tasks = Array.isArray(d.tasks) ? d.tasks : [];
      // Migration: tasks completed before completion timestamps existed start their 24 h now.
      state.tasks.forEach(t => {
        if(t.done && !t.recur && typeof t.completedAt !== 'number') t.completedAt = Date.now();
      });
      // Migration: single-photo era items get a photo count.
      state.tasks.concat(state.events).forEach(it => {
        if(it.hasPhoto && typeof it.photoCount !== 'number') it.photoCount = 1;
      });
    }
  } catch(e){ console.warn('Could not load saved data', e); }
}
function save(){
  localStorage.setItem(STORE_KEY, JSON.stringify({ events: state.events, tasks: state.tasks }));
  // Mirror into IndexedDB so the service worker can check reminders while the app is closed.
  kvSet('state', { events: state.events, tasks: state.tasks }).catch(() => {});
}

/* Small IndexedDB key-value store shared with the service worker. */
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

/* ============ recurrence ============ */
// recur: {freq:'day'|'week'|'month'|'year', interval>=1, weekdays?:[0-6], until?:'YYYY-MM-DD'|null,
//         mode?:'date'|'weekday', nth?:1-4|-1 (last), weekday?:0-6}   (mode applies to month/year)
const NTH_NAMES = { 1:'1st', 2:'2nd', 3:'3rd', 4:'4th', '-1':'last' };
function nthOfMonth(d){ return Math.ceil(d.getDate() / 7); }
function isLastWeekdayOfMonth(d){
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return d.getDate() > daysInMonth - 7;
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
    case 'day':
      return daysBetween(start, d) % iv === 0;
    case 'week': {
      const wd = (item.recur.weekdays && item.recur.weekdays.length) ? item.recur.weekdays : [start.getDay()];
      if(!wd.includes(d.getDay())) return false;
      const weeks = Math.floor(daysBetween(startOfWeek(start), d) / 7);
      return weeks % iv === 0;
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

function recurLabel(r){
  if(!r) return '';
  const unit = { day:'day', week:'week', month:'month', year:'year' }[r.freq];
  let s = r.interval > 1 ? `Repeats every ${r.interval} ${unit}s` : `Repeats every ${unit}`;
  if(r.freq === 'week' && r.weekdays && r.weekdays.length) s += ' on ' + r.weekdays.map(d => DOW[d]).join(', ');
  if((r.freq === 'month' || r.freq === 'year') && r.mode === 'weekday') s += ` on the ${NTH_NAMES[r.nth]} ${DOW[r.weekday]}`;
  if(r.until) s += ` until ${fmtDateShort(r.until)}`;
  return s;
}

/* ============ queries ============ */
function timeSort(field){
  return (a, b) => {
    const at = a[field], bt = b[field];
    if(at && bt) return toMin(at) - toMin(bt);
    if(at) return -1;
    if(bt) return 1;
    return a.title.localeCompare(b.title);
  };
}
// Undated tasks live in the Inbox until completed, then move to the Completed list.
function isArchived(t){ return !t.recur && !t.date && !!t.done; }
function eventsOn(key){ return state.events.filter(e => occursOn(e, key)).sort(timeSort('start')); }
function tasksOn(key){ return state.tasks.filter(t => t.date && occursOn(t, key)).sort(timeSort('time')); }
function inboxTasks(){ return state.tasks.filter(t => !t.date && !isArchived(t)); }
function archivedTasks(){
  return state.tasks.filter(isArchived).sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
}
function taskDoneOn(t, key){ return t.recur ? !!(t.completions && t.completions[key]) : !!t.done; }
function toggleTask(t, key){
  if(t.recur){
    t.completions = t.completions || {};
    if(t.completions[key]) delete t.completions[key]; else t.completions[key] = true;
  } else {
    t.done = !t.done;
    if(t.done) t.completedAt = Date.now(); else delete t.completedAt;
  }
  save();
  render();
}

/* ============ chip / list-item html ============ */
function photoBadge(it){
  const n = it.photoCount != null ? it.photoCount : (it.hasPhoto ? 1 : 0);
  return n ? `<span class="c-cam">📷${n > 1 ? n : ''}</span>` : '';
}

function chipHTML(kind, item, key){
  const color = item.color || EVENT_COLORS[0];
  const rep = item.recur ? '<span class="rep">↻</span>' : '';
  const tip = esc(item.title) + (item.recur ? ' — ' + esc(recurLabel(item.recur)) : '');
  if(kind === 'event'){
    const t = item.start ? `<span class="c-time">${fmtTime(item.start)}</span>` : '';
    return `<div class="chip event" data-edit="event" data-id="${item.id}" style="--c:${color}" title="${tip}">${t}<span class="c-title">${esc(item.title)}</span>${photoBadge(item)}${rep}</div>`;
  }
  const done = taskDoneOn(item, key);
  const t = item.time ? `<span class="c-time">${fmtTime(item.time)}</span>` : '';
  const cam = photoBadge(item);
  return `<div class="chip task${done ? ' done' : ''}" data-edit="task" data-id="${item.id}" style="--c:${color}" title="${tip}">` +
    `<button type="button" class="tick" data-toggle="${item.id}" data-date="${key}" title="Mark ${done ? 'not done' : 'done'}">${done ? '✓' : ''}</button>` +
    `${t}<span class="c-title">${esc(item.title)}</span>${cam}${rep}</div>`;
}

function sideItemHTML(t, key){
  const done = taskDoneOn(t, key);
  const meta = [
    t.date && t.date !== key ? fmtDateShort(t.date) : '',
    t.time ? fmtTime(t.time) : '',
    t.recur ? recurLabel(t.recur) : '',
  ].filter(Boolean).join(' · ');
  const cam = photoBadge(t) ? ' ' + photoBadge(t) : '';
  return `<li class="side-task${done ? ' done' : ''}" data-edit="task" data-id="${t.id}" style="--c:${t.color || '#0ca678'}">` +
    `<button type="button" class="tick" data-toggle="${t.id}" data-date="${key}">${done ? '✓' : ''}</button>` +
    `<div class="st-body"><div class="st-title">${esc(t.title)}${cam}</div>${meta ? `<div class="st-meta">${esc(meta)}</div>` : ''}</div></li>`;
}

/* ============ month view ============ */
function monthHTML(cur){
  const first = new Date(cur.getFullYear(), cur.getMonth(), 1);
  const gridStart = startOfWeek(first);
  const tKey = todayKey();
  let html = '<div class="month-grid">';
  html += DOW.map(d => `<div class="dow">${d}</div>`).join('');
  for(let i = 0; i < 42; i++){
    const d = addDays(gridStart, i);
    const key = toKey(d);
    const cls = ['cell'];
    if(d.getMonth() !== cur.getMonth()) cls.push('other');
    if(key === tKey) cls.push('today');
    const items =
      eventsOn(key).map(e => chipHTML('event', e, key)).join('') +
      tasksOn(key).map(t => chipHTML('task', t, key)).join('');
    html += `<div class="${cls.join(' ')}" data-date="${key}">` +
      `<div class="cell-head"><button type="button" class="daynum" data-day="${key}" title="Open day">${d.getDate()}</button></div>` +
      `<div class="cell-items">${items}</div></div>`;
  }
  return html + '</div>';
}

/* ============ time grid (week / day) ============ */
// Assign overlapping blocks to side-by-side columns.
function layoutBlocks(list){
  const placed = [];
  let cluster = [], cols = [], clusterEnd = -1;
  const flush = () => {
    const n = cols.length || 1;
    cluster.forEach(p => p.count = n);
    cluster = []; cols = [];
  };
  for(const ev of list){
    if(cluster.length && ev.s >= clusterEnd) flush();
    let c = cols.findIndex(end => end <= ev.s);
    if(c === -1){ c = cols.length; cols.push(ev.e); } else { cols[c] = ev.e; }
    const p = { ev, col: c };
    placed.push(p);
    cluster.push(p);
    clusterEnd = Math.max(clusterEnd, ev.e);
  }
  flush();
  return placed;
}

function timeGridHTML(days){
  const tKey = todayKey();
  const gridCols = `grid-template-columns:56px repeat(${days.length},1fr)`;

  let head = `<div class="tg-head" style="${gridCols}"><div class="tg-corner"></div>`;
  let allday = `<div class="tg-allday" style="${gridCols}"><div class="tg-corner">all-day</div>`;
  let cols = '';

  for(const d of days){
    const key = toKey(d);
    head += `<div class="tg-dayhead${key === tKey ? ' today' : ''}">` +
      `<div class="dh-name">${DOW[d.getDay()]}</div>` +
      `<button type="button" class="daynum" data-day="${key}">${d.getDate()}</button></div>`;

    const adItems =
      eventsOn(key).filter(e => !e.start).map(e => chipHTML('event', e, key)).join('') +
      tasksOn(key).filter(t => !t.time).map(t => chipHTML('task', t, key)).join('');
    allday += `<div class="tg-adcell" data-allday="${key}">${adItems}</div>`;

    const list = [];
    for(const e of eventsOn(key)){
      if(!e.start) continue;
      const s = toMin(e.start);
      list.push({ kind:'event', it:e, s, e: Math.max(e.end ? toMin(e.end) : s + 60, s + 15) });
    }
    for(const t of tasksOn(key)){
      if(!t.time) continue;
      const s = toMin(t.time);
      list.push({ kind:'task', it:t, s, e: s + 30 });
    }
    list.sort((a, b) => a.s - b.s || b.e - a.e);

    let blocks = '';
    for(const p of layoutBlocks(list)){
      const { kind, it, s, e: en } = p.ev;
      const top = s / 60 * HOUR_H;
      const h = Math.max((en - s) / 60 * HOUR_H - 2, 18);
      const w = 100 / p.count, l = p.col * w;
      const style = `--c:${it.color || EVENT_COLORS[0]};top:${top}px;height:${h}px;left:${l}%;width:calc(${w}% - 4px)`;
      if(kind === 'event'){
        blocks += `<div class="blk event" data-edit="event" data-id="${it.id}" style="${style}" title="${esc(it.title)}">` +
          `<span class="b-time">${fmtTime(it.start)}${it.end ? ' – ' + fmtTime(it.end) : ''}</span>` +
          `<span class="b-title">${esc(it.title)}${it.recur ? ' ↻' : ''}</span></div>`;
      } else {
        const done = taskDoneOn(it, key);
        blocks += `<div class="blk task${done ? ' done' : ''}" data-edit="task" data-id="${it.id}" style="${style}" title="${esc(it.title)}">` +
          `<button type="button" class="tick" data-toggle="${it.id}" data-date="${key}">${done ? '✓' : ''}</button>` +
          `<span class="b-title">${esc(it.title)}${it.recur ? ' ↻' : ''}</span></div>`;
      }
    }

    let nowLine = '';
    if(key === tKey){
      const n = new Date();
      nowLine = `<div class="now-line" style="top:${(n.getHours() * 60 + n.getMinutes()) / 60 * HOUR_H}px"></div>`;
    }
    cols += `<div class="tg-col" data-date="${key}">${blocks}${nowLine}</div>`;
  }

  let gutter = '<div class="tg-gutter">';
  for(let h = 1; h < 24; h++){
    gutter += `<div class="tg-hour" style="top:${h * HOUR_H}px">${fmtTime(pad(h) + ':00')}</div>`;
  }
  gutter += '</div>';

  return `<div class="tg">${head}</div>${allday}</div>` +
    `<div class="tg-scroll"><div class="tg-body" style="${gridCols}">${gutter}${cols}</div></div></div>`;
}

/* ============ sidebar ============ */
function completedItemHTML(t){
  const when = typeof t.completedAt === 'number' ? new Date(t.completedAt) : null;
  const meta = when ? `Done ${MONTHS_S[when.getMonth()]} ${when.getDate()}, ${when.getFullYear()}` : 'Done';
  return `<li class="side-task done" data-edit="task" data-id="${t.id}" style="--c:${t.color || '#0ca678'}">` +
    `<button type="button" class="tick" data-toggle="${t.id}" title="Mark not done (restores the task)">✓</button>` +
    `<div class="st-body"><div class="st-title">${esc(t.title)}</div>` +
    `<div class="st-meta">${meta}</div></div></li>`;
}

function renderSidebar(){
  const tKey = todayKey();
  const inbox = inboxTasks();
  const today = tasksOn(tKey);
  const completed = archivedTasks();
  $('#inboxList').innerHTML = inbox.length
    ? inbox.map(t => sideItemHTML(t, tKey)).join('')
    : '<li class="empty">No unscheduled tasks</li>';
  $('#todayList').innerHTML = today.length
    ? today.map(t => sideItemHTML(t, tKey)).join('')
    : '<li class="empty">Nothing due today</li>';
  $('#completedList').innerHTML = completed.length
    ? completed.map(completedItemHTML).join('')
    : '<li class="empty">Nothing archived yet</li>';
}

/* ============ toolbar / render ============ */
function periodLabel(){
  const c = fromKey(state.cursor);
  if(state.view === 'month') return `${MONTHS[c.getMonth()]} ${c.getFullYear()}`;
  if(state.view === 'week'){
    const s = startOfWeek(c), e = addDays(s, 6);
    if(s.getFullYear() !== e.getFullYear())
      return `${MONTHS_S[s.getMonth()]} ${s.getDate()}, ${s.getFullYear()} – ${MONTHS_S[e.getMonth()]} ${e.getDate()}, ${e.getFullYear()}`;
    if(s.getMonth() !== e.getMonth())
      return `${MONTHS_S[s.getMonth()]} ${s.getDate()} – ${MONTHS_S[e.getMonth()]} ${e.getDate()}, ${e.getFullYear()}`;
    return `${MONTHS_S[s.getMonth()]} ${s.getDate()} – ${e.getDate()}, ${e.getFullYear()}`;
  }
  return `${DOW[c.getDay()]}, ${MONTHS[c.getMonth()]} ${c.getDate()}, ${c.getFullYear()}`;
}

let savedScroll = null;

function render(){
  $('#periodLabel').textContent = periodLabel();
  document.querySelectorAll('#viewSwitch button').forEach(b =>
    b.classList.toggle('active', b.dataset.view === state.view));

  const prevScroll = $('.tg-scroll');
  if(prevScroll) savedScroll = prevScroll.scrollTop;

  const c = fromKey(state.cursor);
  const root = $('#calRoot');
  if(state.view === 'month'){
    root.innerHTML = monthHTML(c);
  } else {
    const days = state.view === 'week'
      ? Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(c), i))
      : [c];
    root.innerHTML = timeGridHTML(days);
    $('.tg-scroll').scrollTop = savedScroll != null ? savedScroll : 7 * HOUR_H - 8;
  }
  renderSidebar();
}

function navigate(dir){
  const c = fromKey(state.cursor);
  if(state.view === 'month') state.cursor = toKey(new Date(c.getFullYear(), c.getMonth() + dir, 1));
  else if(state.view === 'week') state.cursor = toKey(addDays(c, dir * 7));
  else state.cursor = toKey(addDays(c, dir));
  savedScroll = null;
  render();
}

/* ============ modal ============ */
let modalType = 'event';
let editing = null;
let selectedColor = EVENT_COLORS[0];
let weekdaysSel = new Set();

function syncRepeatUI(){
  const freq = $('#fFreq').value;
  $('#intervalWrap').classList.toggle('hidden', !freq);
  $('#untilWrap').classList.toggle('hidden', !freq);
  $('#weekdayPicker').classList.toggle('hidden', freq !== 'week');
  $('#monthModeWrap').classList.toggle('hidden', freq !== 'month' && freq !== 'year');
  if(freq){
    const n = Math.max(1, parseInt($('#fInterval').value) || 1);
    const unit = { day:'day', week:'week', month:'month', year:'year' }[freq];
    $('#unitLabel').textContent = n > 1 ? unit + 's' : unit;
  }
  if(freq === 'month' || freq === 'year') buildMonthModeOptions(); else syncMonthModeUI();
  updateRepeatSummary();
}

// Build the recurrence rule from the modal's current inputs (null = no repeat).
function buildRecurFromForm(date){
  const freq = $('#fFreq').value;
  if(!freq) return null;
  const recur = { freq, interval: Math.max(1, parseInt($('#fInterval').value) || 1), until: $('#fUntil').value || null };
  if(freq === 'week'){
    recur.weekdays = weekdaysSel.size ? [...weekdaysSel].sort((a, b) => a - b) : (date ? [fromKey(date).getDay()] : []);
  }
  if(freq === 'month' || freq === 'year'){
    if($('#fMonthMode').value === 'weekday'){
      recur.mode = 'weekday';
      recur.nth = parseInt($('#fNth').value);
      recur.weekday = parseInt($('#fNthWeekday').value);
    } else {
      recur.mode = 'date';
    }
  }
  return recur;
}

function updateRepeatSummary(){
  const el = $('#repeatSummary');
  const recur = buildRecurFromForm($('#fDate').value || null);
  el.classList.toggle('hidden', !recur);
  el.textContent = recur ? '↻ ' + recurLabel(recur) : '';
}

// "On" choices for monthly/yearly repeats: the same calendar date, or a freely
// chosen week-of-month + weekday (picked in the Week/Day selects below).
function buildMonthModeOptions(){
  const sel = $('#fMonthMode');
  const prev = sel.value;
  const yearly = $('#fFreq').value === 'year';
  const d = $('#fDate').value ? fromKey($('#fDate').value) : new Date();
  const dateLabel = yearly ? `${MONTHS_S[d.getMonth()]} ${d.getDate()}` : `day ${d.getDate()}`;
  const wdLabel = yearly ? `a weekday of ${MONTHS_S[d.getMonth()]}…` : 'a weekday of the month…';
  sel.innerHTML = `<option value="date">${dateLabel}</option><option value="weekday">${wdLabel}</option>`;
  sel.value = prev === 'weekday' ? 'weekday' : 'date';
  syncMonthModeUI();
}

function syncMonthModeUI(){
  const freq = $('#fFreq').value;
  const show = (freq === 'month' || freq === 'year') && $('#fMonthMode').value === 'weekday';
  $('#nthWrap').classList.toggle('hidden', !show);
  $('#nthWdWrap').classList.toggle('hidden', !show);
}

// Default the Week/Day pickers to the position of the chosen start date.
function prefillNthPickers(){
  const d = $('#fDate').value ? fromKey($('#fDate').value) : new Date();
  const nth = nthOfMonth(d);
  $('#fNth').value = String(nth > 4 ? -1 : nth);
  $('#fNthWeekday').value = String(d.getDay());
}

function renderWeekdayPicker(){
  $('#weekdayPicker').innerHTML = DOW1.map((l, i) =>
    `<button type="button" data-wd="${i}" class="${weekdaysSel.has(i) ? 'on' : ''}" title="${DOW[i]}">${l}</button>`).join('');
}

function renderColorRow(){
  $('#colorRow').innerHTML = EVENT_COLORS.map(c =>
    `<button type="button" data-color="${c}" class="${c === selectedColor ? 'on' : ''}" style="background:${c}" title="${c}"></button>`).join('');
}

function syncTypeUI(){
  document.querySelectorAll('#typeSwitch button').forEach(b =>
    b.classList.toggle('active', b.dataset.type === modalType));
  $('#startLabel').textContent = modalType === 'event' ? 'Start' : 'Time';
  $('#endWrap').classList.toggle('hidden', modalType !== 'event');
}

function openModal(type, preset = {}, item = null){
  modalType = type;
  editing = item;
  $('#typeSwitch').classList.toggle('hidden', !!item);
  $('#modalTitle').classList.toggle('hidden', !item);
  if(item) $('#modalTitle').textContent = 'Edit ' + type;
  $('#deleteBtn').classList.toggle('hidden', !item);

  $('#fTitle').value = item ? item.title : '';
  $('#fDate').value = item ? (item.date || '') : (preset.date || '');
  $('#fStart').value = item ? ((type === 'event' ? item.start : item.time) || '') : (preset.start || '');
  $('#fEnd').value = item ? (item.end || '') : (preset.end || '');
  $('#fNotes').value = item ? (item.notes || '') : '';

  const r = item && item.recur;
  $('#fFreq').value = r ? r.freq : '';
  $('#fInterval').value = r ? r.interval : 1;
  $('#fUntil').value = (r && r.until) || '';
  weekdaysSel = new Set(r && r.weekdays ? r.weekdays : []);
  selectedColor = (item && item.color) || (type === 'task' ? '#0ca678' : EVENT_COLORS[0]);

  syncTypeUI();
  syncRepeatUI();
  $('#fMonthMode').value = r && r.mode === 'weekday' ? 'weekday' : 'date';
  if(r && r.mode === 'weekday'){
    $('#fNth').value = String(r.nth);
    $('#fNthWeekday').value = String(r.weekday);
  } else {
    prefillNthPickers();
  }
  syncMonthModeUI();
  updateRepeatSummary();
  renderWeekdayPicker();
  renderColorRow();

  // Photo section — both tasks and events can carry photos.
  $('#photoField').classList.remove('hidden');
  $('#pfBody').innerHTML = '';
  PhotoAttach.beginModal(item).then(renderPhotoField);

  $('#overlay').classList.remove('hidden');
  $('#fTitle').focus();
}

function closeModal(){
  $('#overlay').classList.add('hidden');
  editing = null;
}

// Render the modal's Photo section: a strip of thumbnails plus an Add button.
function renderPhotoField(){
  const body = $('#pfBody');
  const thumbs = PhotoAttach.thumbs();
  let html = '<div class="pf-strip">';
  for(const t of thumbs){
    html += `<div class="pf-item">` +
      `<img class="pf-thumb" data-pi="${t.index}" src="${t.url}" alt="photo ${t.index + 1}" title="Tap to annotate">` +
      `<button type="button" class="pf-x" data-prm="${t.index}" title="Remove this photo">×</button></div>`;
  }
  html += `<button type="button" class="pf-add" id="pfAdd">📷 Add photo</button></div>`;
  body.innerHTML = html;
  body.querySelectorAll('img.pf-thumb').forEach(img => { img.onload = () => URL.revokeObjectURL(img.src); });
}

async function saveFromForm(){
  const title = $('#fTitle').value.trim();
  if(!title) return;
  const date = $('#fDate').value || null;
  const freq = $('#fFreq').value;

  if(modalType === 'event' && !date){ alert('Events need a date.'); return; }
  if(freq && !date){ alert('A repeating item needs a start date.'); return; }

  const recur = buildRecurFromForm(date);

  const notes = $('#fNotes').value.trim();
  if(modalType === 'event'){
    const it = editing || { id: uid() };
    Object.assign(it, { title, date, start: $('#fStart').value || null, end: $('#fEnd').value || null, notes, color: selectedColor, recur });
    it.photoCount = await PhotoAttach.commit(it.id);
    it.hasPhoto = it.photoCount > 0;
    if(!editing) state.events.push(it);
  } else {
    const it = editing || { id: uid(), done: false, completions: {} };
    Object.assign(it, { title, date, time: $('#fStart').value || null, notes, color: selectedColor, recur });
    it.photoCount = await PhotoAttach.commit(it.id);
    it.hasPhoto = it.photoCount > 0;
    if(!editing) state.tasks.push(it);
  }
  save();
  closeModal();
  render();
}

// Human-readable summary of the open modal's item, for sharing via text/email.
function shareTextForModal(){
  const lines = [];
  const date = $('#fDate').value;
  const start = $('#fStart').value;
  const end = $('#fEnd').value;
  if(date){
    const d = fromKey(date);
    let when = `${DOW[d.getDay()]}, ${MONTHS_S[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
    if(start) when += ` · ${fmtTime(start)}${modalType === 'event' && end ? ' – ' + fmtTime(end) : ''}`;
    lines.push(when);
  } else if(start){
    lines.push(fmtTime(start));
  }
  const recur = buildRecurFromForm(date || null);
  if(recur) lines.push(recurLabel(recur));
  const notes = $('#fNotes').value.trim();
  if(notes) lines.push(notes);
  return lines.join('\n');
}

function shareCurrentItem(){
  const title = $('#fTitle').value.trim();
  if(!title){ alert('Give the item a title first.'); return; }
  const text = [title, shareTextForModal()].filter(Boolean).join('\n');
  PhotoAttach.shareItem({ id: editing && editing.id, title }, text);
}

function deleteEditing(){
  if(!editing) return;
  const msg = `Delete "${editing.title}"${editing.recur ? ' and all its repeats' : ''}?`;
  if(!confirm(msg)) return;
  if(modalType === 'event') state.events = state.events.filter(e => e.id !== editing.id);
  else state.tasks = state.tasks.filter(t => t.id !== editing.id);
  PhotoAttach.deletePhotos(editing.id);
  save();
  closeModal();
  render();
}

/* ============ reminders (30 minutes before timed items) ============ */
const NOTIFY_PREF = 'calendar-app-notify';
const REMIND_BEFORE_MIN = 30;

function notifySupported(){ return typeof Notification !== 'undefined'; }
function notifyEnabled(){
  return notifySupported() && Notification.permission === 'granted' && localStorage.getItem(NOTIFY_PREF) === '1';
}

function syncNotifyBtn(){
  const b = $('#notifyBtn');
  if(!notifySupported()){ b.classList.add('hidden'); return; }
  const on = notifyEnabled();
  b.classList.toggle('off', !on);
  b.title = on
    ? `Reminders on — you'll be notified ${REMIND_BEFORE_MIN} min before timed events and tasks. Click to turn off.`
    : `Turn on reminders (${REMIND_BEFORE_MIN} min before timed events and tasks)`;
}

// Best-effort closed-app reminders: Android wakes the installed PWA's service
// worker a few times a day for a registered periodic sync.
async function setupPeriodicSync(){
  try {
    const reg = await navigator.serviceWorker.ready;
    if(!('periodicSync' in reg)) return 'unsupported';
    await reg.periodicSync.register('calendar-reminders', { minInterval: 60 * 60 * 1000 });
    return 'registered';
  } catch(e){ return 'unavailable'; }
}
async function teardownPeriodicSync(){
  try {
    const reg = await navigator.serviceWorker.ready;
    if('periodicSync' in reg) await reg.periodicSync.unregister('calendar-reminders');
  } catch(e){}
}

async function toggleNotify(){
  if(!notifySupported()) return;
  if(notifyEnabled()){
    localStorage.setItem(NOTIFY_PREF, '0');
    teardownPeriodicSync();
  } else {
    const perm = await Notification.requestPermission();
    if(perm === 'granted'){
      localStorage.setItem(NOTIFY_PREF, '1');
      showNote('Reminders on', `You'll be notified ${REMIND_BEFORE_MIN} minutes before timed events and tasks.`, 'reminders-on');
      setupPeriodicSync();
      checkReminders();
    } else {
      alert('Notifications are blocked for this app. Allow them in your browser\'s site settings to use reminders.');
    }
  }
  syncNotifyBtn();
}

function showNote(title, body, tag){
  const opts = { body, tag, icon: 'icon-192.png', badge: 'icon-192.png' };
  const fallback = () => { try { new Notification(title, opts); } catch(e){} };
  if(navigator.serviceWorker){
    navigator.serviceWorker.getRegistration()
      .then(reg => { if(reg && reg.showNotification) reg.showNotification(title, opts); else fallback(); })
      .catch(fallback);
  } else fallback();
}

async function checkReminders(){
  if(!notifyEnabled()) return;
  const key = todayKey();
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  // Dedupe map lives in IndexedDB, shared with the service worker, so the
  // page and background checks never notify twice for the same occurrence.
  const notified = (await kvGet('notified').catch(() => null)) || {};
  let dirty = false;

  const consider = (item, timeStr, kind) => {
    if(!timeStr) return;
    const lead = toMin(timeStr) - nowMin;
    if(lead <= 0 || lead > REMIND_BEFORE_MIN) return;
    const nk = `${item.id}:${key}`;
    if(notified[nk]) return;
    showNote(item.title, `${kind === 'event' ? 'Starts' : 'Due'} at ${fmtTime(timeStr)} — in ${lead} min`, nk);
    notified[nk] = Date.now();
    dirty = true;
  };

  eventsOn(key).forEach(e => consider(e, e.start, 'event'));
  tasksOn(key).forEach(t => { if(!taskDoneOn(t, key)) consider(t, t.time, 'task'); });

  // prune old dedupe entries
  const cutoff = Date.now() - 2 * 86400000;
  for(const k of Object.keys(notified)){
    if(notified[k] < cutoff){ delete notified[k]; dirty = true; }
  }
  if(dirty) await kvSet('notified', notified).catch(() => {});
}

/* ============ wiring ============ */
function init(){
  load();
  PhotoAttach.init(renderPhotoField);

  $('#notifyBtn').addEventListener('click', toggleNotify);
  syncNotifyBtn();
  setInterval(checkReminders, 30 * 1000);
  setTimeout(checkReminders, 2000);
  // Coming back to the app is a natural moment to catch up on due reminders.
  document.addEventListener('visibilitychange', () => { if(!document.hidden) checkReminders(); });
  // Seed the service worker's mirror and keep background checks registered.
  kvSet('state', { events: state.events, tasks: state.tasks }).catch(() => {});
  if(notifyEnabled()) setupPeriodicSync();

  // Photo section buttons (delegated — the section's contents are re-rendered).
  $('#photoField').addEventListener('click', e => {
    const rm = e.target.closest('[data-prm]');
    const thumb = e.target.closest('[data-pi]');
    if(rm){
      PhotoAttach.removeAt(Number(rm.dataset.prm));
    } else if(thumb){
      PhotoAttach.edit(Number(thumb.dataset.pi));
    } else if(e.target.closest('#pfAdd')){
      PhotoAttach.add();
    }
  });

  // Phone bottom tabs: switch between the calendar pane and the tasks pane.
  $('#mobileTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-tab]');
    if(!b) return;
    document.body.classList.toggle('tab-tasks', b.dataset.tab === 'tasks');
    document.querySelectorAll('#mobileTabs button').forEach(x => x.classList.toggle('active', x === b));
  });

  $('#todayBtn').addEventListener('click', () => { state.cursor = todayKey(); savedScroll = null; render(); });
  $('#prevBtn').addEventListener('click', () => navigate(-1));
  $('#nextBtn').addEventListener('click', () => navigate(1));
  $('#viewSwitch').addEventListener('click', e => {
    const b = e.target.closest('button[data-view]');
    if(b){ state.view = b.dataset.view; savedScroll = null; render(); }
  });
  $('#newEventBtn').addEventListener('click', () => openModal('event', { date: state.cursor }));
  $('#newTaskBtn').addEventListener('click', () => openModal('task', { date: state.cursor }));

  const addQuickTask = () => {
    const title = $('#quickAddInput').value.trim();
    if(!title) return;
    state.tasks.push({ id: uid(), title, date: null, time: null, notes: '', color: '#0ca678', done: false, completions: {}, recur: null });
    $('#quickAddInput').value = '';
    save();
    render();
  };
  $('#quickAdd').addEventListener('submit', e => { e.preventDefault(); addQuickTask(); });
  $('#quickAddInput').addEventListener('keydown', e => {
    if(e.key === 'Enter'){ e.preventDefault(); addQuickTask(); }
  });

  // Calendar + sidebar interactions (delegated).
  document.addEventListener('click', e => {
    if(e.target.closest('.modal')) return;

    const tick = e.target.closest('[data-toggle]');
    if(tick){
      const t = state.tasks.find(x => x.id === tick.dataset.toggle);
      if(t) toggleTask(t, tick.dataset.date || todayKey());
      return;
    }
    const edit = e.target.closest('[data-edit]');
    if(edit){
      const kind = edit.dataset.edit;
      const it = (kind === 'event' ? state.events : state.tasks).find(x => x.id === edit.dataset.id);
      if(it) openModal(kind, {}, it);
      return;
    }
    const day = e.target.closest('[data-day]');
    if(day){
      state.cursor = day.dataset.day;
      state.view = 'day';
      savedScroll = null;
      render();
      return;
    }
    const ad = e.target.closest('[data-allday]');
    if(ad){
      openModal('event', { date: ad.dataset.allday });
      return;
    }
    const col = e.target.closest('.tg-col');
    if(col){
      const rect = col.getBoundingClientRect();
      const min = Math.min(23 * 60, Math.max(0, Math.floor((e.clientY - rect.top) / HOUR_H * 60 / 30) * 30));
      openModal('event', { date: col.dataset.date, start: minToTime(min), end: minToTime(Math.min(min + 60, 23 * 60 + 59)) });
      return;
    }
    const cell = e.target.closest('.cell[data-date]');
    if(cell) openModal('event', { date: cell.dataset.date });
  });

  // Modal controls
  $('#typeSwitch').addEventListener('click', e => {
    const b = e.target.closest('button[data-type]');
    if(b && !editing){
      modalType = b.dataset.type;
      selectedColor = modalType === 'task' ? '#0ca678' : EVENT_COLORS[0];
      syncTypeUI(); renderColorRow();
    }
  });
  $('#fFreq').addEventListener('change', () => {
    if($('#fFreq').value === 'week' && !weekdaysSel.size){
      const d = $('#fDate').value ? fromKey($('#fDate').value) : new Date();
      weekdaysSel.add(d.getDay());
      renderWeekdayPicker();
    }
    syncRepeatUI();
  });
  $('#fInterval').addEventListener('input', syncRepeatUI);
  $('#fDate').addEventListener('change', () => {
    const f = $('#fFreq').value;
    if(f === 'month' || f === 'year') buildMonthModeOptions();
    updateRepeatSummary();
  });
  $('#weekdayPicker').addEventListener('click', e => {
    const b = e.target.closest('button[data-wd]');
    if(!b) return;
    const wd = Number(b.dataset.wd);
    if(weekdaysSel.has(wd)) weekdaysSel.delete(wd); else weekdaysSel.add(wd);
    renderWeekdayPicker();
    updateRepeatSummary();
  });
  $('#fUntil').addEventListener('change', updateRepeatSummary);
  $('#fMonthMode').addEventListener('change', () => {
    if($('#fMonthMode').value === 'weekday') prefillNthPickers();
    syncMonthModeUI();
    updateRepeatSummary();
  });
  $('#fNth').addEventListener('change', updateRepeatSummary);
  $('#fNthWeekday').addEventListener('change', updateRepeatSummary);
  $('#colorRow').addEventListener('click', e => {
    const b = e.target.closest('button[data-color]');
    if(b){ selectedColor = b.dataset.color; renderColorRow(); }
  });
  $('#itemForm').addEventListener('submit', e => { e.preventDefault(); saveFromForm(); });
  $('#cancelBtn').addEventListener('click', closeModal);
  $('#closeModalBtn').addEventListener('click', closeModal);
  $('#deleteBtn').addEventListener('click', deleteEditing);
  $('#shareBtn').addEventListener('click', shareCurrentItem);
  $('#overlay').addEventListener('click', e => { if(e.target === $('#overlay')) closeModal(); });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && !$('#overlay').classList.contains('hidden')) closeModal();
  });

  render();
}

init();
