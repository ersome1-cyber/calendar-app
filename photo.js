'use strict';
/* photo.js — snap-and-annotate photos for calendar tasks AND events.
   An item may carry any number of annotated photos (item.photoCount). Each
   photo is an IndexedDB record {id, owner, image, thumb, ts} indexed by owner
   (the task/event id), so localStorage (the calendar state) stays small.

   Exposes window.PhotoAttach, used by app.js at the item lifecycle points:
     beginModal(item)   – load an item's photos into the open modal
     count()            – photos currently attached in the modal
     thumbs()           – [{index, url}] for rendering the thumbnail strip
     add()              – open the picker/annotator for a new photo
     edit(i)            – re-annotate photo i
     removeAt(i)        – drop photo i from the modal (persisted on Save)
     commit(itemId)     – persist the modal's photos; returns the count
     deletePhotos(id)   – drop all of an item's photos (on item delete)
     shareItem(item)    – share the annotated images via the native share sheet
*/
(function (global) {

  /* ------------- IndexedDB store ({id, owner, image, thumb, ts}) ----------- */
  const DB_NAME = 'calendar-photos', STORE = 'photos', VERSION = 2;
  let _db = null;
  function openDB() {
    if (_db) return Promise.resolve(_db);
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, VERSION);
      r.onupgradeneeded = ev => {
        const db = r.result;
        const store = db.objectStoreNames.contains(STORE)
          ? r.transaction.objectStore(STORE)
          : db.createObjectStore(STORE, { keyPath: 'id' });
        if (!store.indexNames.contains('owner')) store.createIndex('owner', 'owner');
        if (ev.oldVersion === 1) {
          // v1 records were one-per-task, keyed by the task id itself.
          store.openCursor().onsuccess = e2 => {
            const cur = e2.target.result;
            if (cur) {
              if (!cur.value.owner) cur.update(Object.assign(cur.value, { owner: cur.value.id, ts: 0 }));
              cur.continue();
            }
          };
        }
      };
      r.onsuccess = () => { _db = r.result; res(_db); };
      r.onerror = () => rej(r.error);
    });
  }
  function tx(mode) { return openDB().then(db => db.transaction(STORE, mode).objectStore(STORE)); }
  const Store = {
    async byOwner(owner) {
      const s = await tx('readonly');
      return new Promise((res, rej) => {
        const r = s.index('owner').getAll(owner);
        r.onsuccess = () => res(r.result || []);
        r.onerror = () => rej(r.error);
      });
    },
    async replaceOwner(owner, recs) {
      const s = await tx('readwrite');
      return new Promise((res, rej) => {
        const keysReq = s.index('owner').getAllKeys(owner);
        keysReq.onsuccess = () => {
          keysReq.result.forEach(k => s.delete(k));
          recs.forEach(rec => s.put(rec));
          s.transaction.oncomplete = () => res();
          s.transaction.onerror = () => rej(s.transaction.error);
        };
        keysReq.onerror = () => rej(keysReq.error);
      });
    },
  };

  const $ = s => document.querySelector(s);
  const newPid = () => (crypto.randomUUID ? crypto.randomUUID() : 'p-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  let drafts = [];        // [{pid, image:Blob, thumb:Blob}] for the open modal
  let editIndex = null;   // draft being re-annotated (null = adding a new one)
  let onChange = null;    // callback to refresh the modal photo section

  /* ---------------- annotation overlay wiring ------------------------------ */
  function toast(msg) {
    const t = $('#peToast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, 2200);
  }

  function showEditor() { $('#photoEditor').classList.remove('hidden'); }
  function hideEditor() { $('#photoEditor').classList.add('hidden'); }

  function setPickerMode(showPicker) {
    $('#pePicker').hidden = !showPicker;
    $('#peStage').hidden = showPicker;
    $('#peToolbar').hidden = showPicker;
  }

  async function openEditor(existing) {
    showEditor();
    if (existing) {
      setPickerMode(false);
      await Editor.loadComposite(existing.image);
    } else {
      setPickerMode(true);
      Editor._ready = false;
    }
  }

  async function onPhotoChosen(file) {
    if (!file) return;
    try {
      setPickerMode(false);
      await Editor.loadImage(file);
    } catch (e) {
      toast('Could not load that image');
      setPickerMode(true);
    }
  }

  async function finishEditor() {
    if (!Editor.hasImage()) { hideEditor(); return; }
    const image = await Editor.exportBlob('image/jpeg', 0.9);
    const thumb = await Editor.thumbBlob();
    if (editIndex != null && drafts[editIndex]) {
      drafts[editIndex] = { pid: drafts[editIndex].pid, image, thumb };
    } else {
      drafts.push({ pid: newPid(), image, thumb });
    }
    editIndex = null;
    hideEditor();
    onChange && onChange();
  }

  function wireEditor() {
    $('#peBack').addEventListener('click', hideEditor);       // cancel edits
    $('#peDone').addEventListener('click', finishEditor);
    $('#peCamera').addEventListener('change', e => onPhotoChosen(e.target.files[0]));
    $('#peGallery').addEventListener('change', e => onPhotoChosen(e.target.files[0]));

    document.querySelectorAll('#peToolbar .pe-tool[data-tool]').forEach(b =>
      b.addEventListener('click', () => {
        document.querySelectorAll('#peToolbar .pe-tool[data-tool]').forEach(x => x.classList.remove('on'));
        b.classList.add('on');
        Editor.setTool(b.dataset.tool);
        $('#peTextbar').hidden = b.dataset.tool !== 'text';
      }));
    document.querySelectorAll('#peToolbar .pe-swatch').forEach(s =>
      s.addEventListener('click', () => {
        document.querySelectorAll('#peToolbar .pe-swatch').forEach(x => x.classList.remove('on'));
        s.classList.add('on');
        Editor.setColor(s.dataset.color);
      }));
    $('#peSize').addEventListener('input', e => Editor.setSize(e.target.value));
    $('#peText').addEventListener('input', e => Editor.setPendingText(e.target.value));
    $('#peUndo').addEventListener('click', () => Editor.undo());
    $('#peClear').addEventListener('click', () => Editor.clearMarks());
  }

  /* ---------------- public API used by app.js ------------------------------ */
  const PhotoAttach = {
    async init(changeCb) {
      onChange = changeCb;
      Editor.init({ bgCanvas: $('#peBg'), drawCanvas: $('#peDraw'), wrap: $('#peWrap') });
      wireEditor();
    },

    /** Load an item's existing photos (if any) as the modal's drafts. */
    async beginModal(item) {
      drafts = [];
      editIndex = null;
      if (item) {
        const recs = await Store.byOwner(item.id);
        recs.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        drafts = recs.map(r => ({ pid: r.id, image: r.image, thumb: r.thumb }));
      }
    },

    count() { return drafts.length; },
    thumbs() { return drafts.map((d, i) => ({ index: i, url: URL.createObjectURL(d.thumb) })); },

    /** Open the picker/annotator to add a new photo. */
    add() { editIndex = null; return openEditor(null); },

    /** Re-annotate an existing photo. */
    edit(i) { editIndex = i; return openEditor(drafts[i]); },

    /** Remove one photo from the open modal (persisted on Save). */
    removeAt(i) { drafts.splice(i, 1); onChange && onChange(); },

    /** Persist the modal's photos for an item id. Returns how many exist. */
    async commit(itemId) {
      const now = Date.now();
      await Store.replaceOwner(itemId, drafts.map((d, i) =>
        ({ id: d.pid, owner: itemId, image: d.image, thumb: d.thumb, ts: now + i })));
      return drafts.length;
    },

    async deletePhotos(itemId) { await Store.replaceOwner(itemId, []); },

    /** Share an item's details (text) and photos via the native share sheet;
        falls back to an email draft + photo downloads where there is none. */
    async shareItem(item, text) {
      const list = drafts.length ? drafts : await Store.byOwner(item.id || '');
      const title = item.title || 'Calendar item';
      const body = text || [item.title, item.notes].filter(Boolean).join('\n');
      const base = (item.title || 'item').replace(/[^\w\-]+/g, '_').slice(0, 40) || 'photo';
      const files = list.map((r, i) =>
        new File([r.image], `${base}${list.length > 1 ? '-' + (i + 1) : ''}.jpg`, { type: 'image/jpeg' }));

      // Native share sheet (Android/iOS): user picks Messages, Gmail, etc.
      if (files.length && navigator.canShare && navigator.canShare({ files })) {
        try { await navigator.share({ files, title, text: body }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      if (navigator.share) {
        try { await navigator.share({ title, text: body }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }

      // Fallback: download the photos, then open an email draft with the text.
      files.forEach(f => {
        const url = URL.createObjectURL(f);
        const a = document.createElement('a');
        a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      });
      window.location.href = `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
      toast(files.length ? 'Email draft opened — attach the downloaded photo(s)' : 'Email draft opened');
    },
  };

  global.PhotoAttach = PhotoAttach;
})(window);
