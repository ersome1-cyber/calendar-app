/* editor.js — photo annotation on a two-layer canvas.
   bgCanvas   = the photo (never drawn on directly by the user)
   drawCanvas = a transparent overlay that holds all marks
   Export composites the two. Eraser only clears the overlay, so the
   photo underneath is never destroyed. */
(function (global) {
  const MAX_DIM = 1600;   // cap exported resolution for sane file sizes
  const UNDO_DEPTH = 25;

  const Editor = {
    bg: null, draw: null, bgCtx: null, drawCtx: null, wrap: null,
    tool: 'pen', color: '#ef4444', size: 8,
    drawing: false, last: null, undoStack: [], pendingText: '',
    _ready: false,

    /** Wire up once. */
    init({ bgCanvas, drawCanvas, wrap }) {
      this.bg = bgCanvas; this.draw = drawCanvas; this.wrap = wrap;
      this.bgCtx = bgCanvas.getContext('2d');
      this.drawCtx = drawCanvas.getContext('2d');

      const d = this.draw;
      d.addEventListener('pointerdown', (e) => this._down(e));
      d.addEventListener('pointermove', (e) => this._move(e));
      d.addEventListener('pointerup',   (e) => this._up(e));
      d.addEventListener('pointercancel', (e) => this._up(e));
      d.addEventListener('pointerleave', (e) => { if (this.drawing) this._up(e); });
    },

    /** Load an image Blob/File onto the background layer and size everything. */
    async loadImage(blob) {
      const url = URL.createObjectURL(blob);
      try {
        const img = await new Promise((res, rej) => {
          const i = new Image();
          i.onload = () => res(i); i.onerror = rej; i.src = url;
        });
        let { width, height } = img;
        const scale = Math.min(1, MAX_DIM / Math.max(width, height));
        width = Math.round(width * scale);
        height = Math.round(height * scale);

        [this.bg, this.draw].forEach((c) => { c.width = width; c.height = height; });
        this.bgCtx.drawImage(img, 0, 0, width, height);
        this.drawCtx.clearRect(0, 0, width, height);
        this.undoStack = [];
        this._ready = true;
      } finally {
        URL.revokeObjectURL(url);
      }
    },

    /** Load an already-composited image (for re-editing an existing task).
        We put it on the background layer; further edits are new overlay marks. */
    async loadComposite(blob) {
      await this.loadImage(blob);
    },

    hasImage() { return this._ready; },

    setTool(t)  { this.tool = t; },
    setColor(c) { this.color = c; },
    setSize(s)  { this.size = Number(s); },
    setPendingText(t) { this.pendingText = t; },

    /* ---------- pointer → canvas coordinate mapping ---------- */
    _pos(e) {
      const r = this.draw.getBoundingClientRect();
      return {
        x: (e.clientX - r.left) * (this.draw.width / r.width),
        y: (e.clientY - r.top) * (this.draw.height / r.height),
      };
    },

    _snapshot() {
      try {
        this.undoStack.push(this.drawCtx.getImageData(0, 0, this.draw.width, this.draw.height));
        if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
      } catch (_) { /* ignore */ }
    },

    undo() {
      const prev = this.undoStack.pop();
      if (prev) this.drawCtx.putImageData(prev, 0, 0);
    },

    clearMarks() {
      if (!this._ready) return;
      this._snapshot();
      this.drawCtx.clearRect(0, 0, this.draw.width, this.draw.height);
    },

    /* ---------- drawing ---------- */
    _down(e) {
      if (!this._ready) return;
      e.preventDefault();
      const p = this._pos(e);

      if (this.tool === 'text') {
        this._stampText(p);
        return;
      }

      this._snapshot();
      this.drawing = true;
      this.last = p;
      this.startPt = p;

      if (this.tool === 'arrow') return; // arrow is drawn on release

      // dot for a single tap
      this._stroke(p, p);
      this.draw.setPointerCapture?.(e.pointerId);
    },

    _move(e) {
      if (!this.drawing) return;
      e.preventDefault();
      const p = this._pos(e);
      if (this.tool === 'arrow') {
        // live-preview the arrow by restoring last snapshot then redrawing
        const snap = this.undoStack[this.undoStack.length - 1];
        if (snap) this.drawCtx.putImageData(snap, 0, 0);
        this._arrow(this.startPt, p);
      } else {
        this._stroke(this.last, p);
        this.last = p;
      }
    },

    _up(e) {
      if (!this.drawing) return;
      if (this.tool === 'arrow') {
        const p = this._pos(e);
        const snap = this.undoStack[this.undoStack.length - 1];
        if (snap) this.drawCtx.putImageData(snap, 0, 0);
        this._arrow(this.startPt, p);
      }
      this.drawing = false;
      this.last = null;
    },

    _stroke(a, b) {
      const ctx = this.drawCtx;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (this.tool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = this.size * 2.2;
        ctx.strokeStyle = 'rgba(0,0,0,1)';
      } else if (this.tool === 'marker') {
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = this.size * 2.4;
        ctx.strokeStyle = this.color;
      } else { // pen
        ctx.globalCompositeOperation = 'source-over';
        ctx.lineWidth = this.size;
        ctx.strokeStyle = this.color;
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    },

    _arrow(a, b) {
      const ctx = this.drawCtx;
      const head = Math.max(14, this.size * 2.4);
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      ctx.save();
      ctx.strokeStyle = this.color;
      ctx.fillStyle = this.color;
      ctx.lineWidth = this.size;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - head * Math.cos(ang - Math.PI / 6), b.y - head * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(b.x - head * Math.cos(ang + Math.PI / 6), b.y - head * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    },

    _stampText(p) {
      const txt = (this.pendingText || '').trim();
      if (!txt) { global.App && App.toast('Type a label first, then tap the photo'); return; }
      this._snapshot();
      const ctx = this.drawCtx;
      const fontPx = Math.max(20, this.size * 5.5);
      ctx.save();
      ctx.font = `700 ${fontPx}px -apple-system,Segoe UI,Roboto,sans-serif`;
      ctx.textBaseline = 'top';
      ctx.lineJoin = 'round';
      // outline for legibility on any background
      ctx.strokeStyle = 'rgba(0,0,0,.85)';
      ctx.lineWidth = Math.max(3, fontPx / 7);
      ctx.strokeText(txt, p.x, p.y);
      ctx.fillStyle = this.color;
      ctx.fillText(txt, p.x, p.y);
      ctx.restore();
    },

    /* ---------- export ---------- */
    exportBlob(type = 'image/jpeg', quality = 0.9) {
      const out = document.createElement('canvas');
      out.width = this.bg.width; out.height = this.bg.height;
      const ctx = out.getContext('2d');
      if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height); }
      ctx.drawImage(this.bg, 0, 0);
      ctx.drawImage(this.draw, 0, 0);
      return new Promise((res) => out.toBlob(res, type, quality));
    },

    /** Small square thumbnail for the board. */
    thumbBlob(size = 400) {
      const out = document.createElement('canvas');
      out.width = out.height = size;
      const ctx = out.getContext('2d');
      const s = Math.min(this.bg.width, this.bg.height);
      const sx = (this.bg.width - s) / 2, sy = (this.bg.height - s) / 2;
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size);
      ctx.drawImage(this.bg, sx, sy, s, s, 0, 0, size, size);
      ctx.drawImage(this.draw, sx, sy, s, s, 0, 0, size, size);
      return new Promise((res) => out.toBlob(res, 'image/jpeg', 0.8));
    },
  };

  global.Editor = Editor;
})(window);
