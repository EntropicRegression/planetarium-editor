// Painting straight onto a layer's picture.
//
// Opens on one image layer and edits its picture at full resolution, in the picture's own pixels
// (so the layer's placement, rotation and crop do not matter). Three tools: a brush, an eraser
// and an eyedropper, each with its own size, strength and edge falloff. The colour is chosen on
// a palette (saturation/brightness square, hue strip, alpha strip) and carries its own alpha.
//
// A stroke is stamped into a separate buffer and laid over the picture as a whole, so "strength"
// is the opacity of the stroke however often it crosses itself. Nothing touches the editor until
// "Apply": then the picture is replaced as a single undo step there.
(function () {
  'use strict';

  const t = window.WallI18n.t;
  const $ = (id) => document.getElementById(id);

  const MAX_SIZE = 1000;
  /** Undo steps are kept until the pixels they hold add up to this many bytes. */
  const HISTORY_BYTES = 400e6;
  /** Longest side of the pictures of the other layers shown around the one being painted. */
  const CONTEXT_SIDE = 1600;
  const MAX_RECENT = 12;
  const STORE_KEY = 'wall-paint';
  const TOOLS = ['brush', 'eraser', 'picker'];

  /** Per tool: size is a diameter in picture pixels; strength and falloff run 0..1. */
  const settings = {
    brush: { size: 40, strength: 1, falloff: 0.3 },
    eraser: { size: 60, strength: 1, falloff: 0.3 },
    picker: { size: 1, strength: 1, falloff: 0 },
  };
  let tool = 'brush';
  /** The paint colour: hue 0..360, saturation, value and alpha 0..1. */
  const color = { h: 255, s: 0.45, v: 1, a: 1 };
  /** Colours painted with lately, newest first, as #rrggbbaa. */
  let recent = [];

  /** The layer being painted: its canvases and undo steps. Null while the dialog is closed. */
  let session = null;
  const view = { scale: 1, x: 0, y: 0, auto: true };
  let stroke = null;
  let pan = null;
  let picking = false;
  let spaceDown = false;
  let frame = 0;

  // ---------------------------------------------------------------- colour

  function hsvToRgb(h, s, v) {
    const f = (n) => {
      const k = (n + h / 60) % 6;
      return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
    };
    return [f(5), f(3), f(1)];
  }

  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
    }
    return { h, s: max ? d / max : 0, v: max };
  }

  const hex2 = (n) => Math.round(n).toString(16).padStart(2, '0');
  const rgb = () => hsvToRgb(color.h, color.s, color.v);
  const hex = () => `#${rgb().map(hex2).join('')}`;
  const hex8 = () => hex() + hex2(color.a * 255);

  /** Reads #rgb, #rrggbb or #rrggbbaa; null if it is none of them. */
  function parseHex(text) {
    let s = String(text).trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(s)) s = s.replace(/./g, '$&$&');
    if (!/^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) return null;
    const n = (i) => parseInt(s.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: s.length === 8 ? n(6) / 255 : null };
  }

  /** Sets the colour from red, green and blue; grey keeps the hue it had, so the palette does not jump. */
  function setRgb(r, g, b) {
    const next = rgbToHsv(r, g, b);
    if (next.s > 0 && next.v > 0) color.h = next.h;
    if (next.v > 0) color.s = next.s;
    color.v = next.v;
    syncColor();
  }

  function checker(ctx, w, h, size) {
    for (let y = 0; y < h; y += size) {
      for (let x = 0; x < w; x += size) {
        ctx.fillStyle = ((x + y) / size) % 2 ? '#8a8d99' : '#c9cbd3';
        ctx.fillRect(x, y, size, size);
      }
    }
  }

  function marker(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#000';
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }

  /** Redraws the palette and everything that shows the colour. */
  function syncColor() {
    const [r, g, b] = rgb();
    const sv = $('paintSV');
    let ctx = sv.getContext('2d');
    ctx.fillStyle = `hsl(${color.h}, 100%, 50%)`;
    ctx.fillRect(0, 0, sv.width, sv.height);
    let grad = ctx.createLinearGradient(0, 0, sv.width, 0);
    grad.addColorStop(0, '#fff');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, sv.width, sv.height);
    grad = ctx.createLinearGradient(0, 0, 0, sv.height);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, '#000');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, sv.width, sv.height);
    marker(ctx, color.s * sv.width, (1 - color.v) * sv.height, 6);

    const hue = $('paintHue');
    ctx = hue.getContext('2d');
    grad = ctx.createLinearGradient(0, 0, hue.width, 0);
    for (let i = 0; i <= 6; i++) grad.addColorStop(i / 6, `hsl(${i * 60}, 100%, 50%)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, hue.width, hue.height);
    marker(ctx, color.h / 360 * hue.width, hue.height / 2, hue.height / 2 - 2);

    const alpha = $('paintAlpha');
    ctx = alpha.getContext('2d');
    checker(ctx, alpha.width, alpha.height, alpha.height / 2);
    grad = ctx.createLinearGradient(0, 0, alpha.width, 0);
    grad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    grad.addColorStop(1, `rgb(${r},${g},${b})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, alpha.width, alpha.height);
    marker(ctx, color.a * alpha.width, alpha.height / 2, alpha.height / 2 - 2);

    $('paintSwatch').style.setProperty('--color', `rgba(${r},${g},${b},${color.a})`);
    if (document.activeElement !== $('paintHex')) $('paintHex').value = hex().toUpperCase();
    if (document.activeElement !== $('paintAlphaNum')) $('paintAlphaNum').value = Math.round(color.a * 100);
    store();
  }

  /** Calls `set(x, y)` with the pointer's place on `el`, 0..1 each way, while it is dragged. */
  function dragOn(el, set) {
    const at = (event) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      set(clamp((event.clientX - rect.left) / rect.width, 0, 1), clamp((event.clientY - rect.top) / rect.height, 0, 1));
      syncColor();
    };
    el.addEventListener('pointerdown', (event) => {
      el.setPointerCapture(event.pointerId);
      at(event);
    });
    el.addEventListener('pointermove', (event) => {
      if (el.hasPointerCapture(event.pointerId)) at(event);
    });
  }

  function renderRecent() {
    const box = $('paintRecent');
    box.textContent = '';
    for (const value of recent) {
      const c = parseHex(value);
      if (!c) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'paint-chip';
      button.style.setProperty('--color', `rgba(${c.r},${c.g},${c.b},${c.a})`);
      button.title = value.toUpperCase();
      button.setAttribute('aria-label', t`用過的顏色 ${value.toUpperCase()}`);
      button.addEventListener('click', () => {
        color.a = c.a;
        setRgb(c.r, c.g, c.b);
      });
      box.appendChild(button);
    }
    $('paintRecentRow').hidden = !recent.length;
  }

  function remember() {
    const value = hex8();
    recent = [value, ...recent.filter((v) => v !== value)].slice(0, MAX_RECENT);
    renderRecent();
    store();
  }

  // ---------------------------------------------------------------- settings

  function store() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ settings, color, recent }));
    } catch (error) {
      // Private windows have no storage; the settings then last until the page closes.
    }
  }

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (!saved) return;
      for (const name of TOOLS) {
        const s = saved.settings && saved.settings[name];
        if (!s) continue;
        settings[name].size = clamp(Number(s.size) || 1, 1, MAX_SIZE);
        settings[name].strength = clamp(Number(s.strength) || 0.01, 0.01, 1);
        settings[name].falloff = clamp(Number(s.falloff) || 0, 0, 1);
      }
      if (saved.color) {
        color.h = clamp(Number(saved.color.h) || 0, 0, 360);
        color.s = clamp(Number(saved.color.s) || 0, 0, 1);
        color.v = clamp(Number(saved.color.v) || 0, 0, 1);
        color.a = clamp(Number(saved.color.a) || 0, 0, 1);
      }
      if (Array.isArray(saved.recent)) recent = saved.recent.filter(parseHex).slice(0, MAX_RECENT);
    } catch (error) {
      // Unreadable settings: keep the defaults.
    }
  }

  // The size slider is exponential, so small brushes get as much of its travel as large ones.
  const sizeToSlider = (size) => Math.log(size) / Math.log(MAX_SIZE);
  const sliderToSize = (value) => Math.round(Math.pow(MAX_SIZE, value));

  function syncSettings() {
    const s = settings[tool];
    $('paintSize').value = sizeToSlider(s.size);
    $('paintStrength').value = Math.round(s.strength * 100);
    $('paintFalloff').value = Math.round(s.falloff * 100);
    for (const [id, value] of [['paintSizeNum', s.size], ['paintStrengthNum', Math.round(s.strength * 100)], ['paintFalloffNum', Math.round(s.falloff * 100)]]) {
      if (document.activeElement !== $(id)) $(id).value = value;
    }
    $('paintToolHint').textContent = tool === 'picker'
      ? t`大小是取樣範圍,會取範圍內的平均顏色;強度是取到的顏色蓋過目前顏色的比例;邊緣柔化越高,越偏重中心的顏色。`
      : tool === 'eraser'
        ? t`強度是一筆擦掉多少(100 擦到全透明);邊緣柔化 0 是硬邊,越高邊緣淡出得越早。`
        : t`強度是一筆的不透明度,同一筆重疊不會變深;邊緣柔化 0 是硬邊,越高邊緣淡出得越早。`;
    drawTip();
    updateCursor();
    store();
  }

  /** Shows the tip of the current tool as it would land on the picture: its shape and falloff. */
  function drawTip() {
    const el = $('paintTip');
    const ctx = el.getContext('2d');
    ctx.clearRect(0, 0, el.width, el.height);
    checker(ctx, el.width, el.height, 8);
    const s = settings[tool];
    const [r, g, b] = tool === 'eraser' ? [20, 21, 26] : rgb();
    const stamp = makeStamp(el.width - 8, s.falloff, `${r},${g},${b}`);
    ctx.globalAlpha = tool === 'brush' ? s.strength * color.a : s.strength;
    ctx.drawImage(stamp.canvas, el.width / 2 - stamp.half, el.height / 2 - stamp.half);
    ctx.globalAlpha = 1;
  }

  function setTool(next) {
    tool = next;
    document.querySelectorAll('#paintTools [data-tool]').forEach((button) => {
      const on = button.dataset.tool === next;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    });
    syncSettings();
  }

  function setSize(size) {
    settings[tool].size = clamp(Math.round(size) || 1, 1, MAX_SIZE);
    syncSettings();
  }

  // ---------------------------------------------------------------- the brush

  /** How strongly a tip acts at `d` (0 centre .. 1 rim) for an edge falloff of 0..1. */
  function profile(d, falloff) {
    const hard = 1 - falloff;
    if (d <= hard) return 1;
    if (d >= 1) return 0;
    return 0.5 + 0.5 * Math.cos(Math.PI * (d - hard) / (1 - hard));
  }

  /** One dab of the tip: a disc `size` across in the colour "r,g,b", fading out per `falloff`. */
  function makeStamp(size, falloff, rgbText) {
    const n = Math.ceil(size) + 2;
    const canvas = document.createElement('canvas');
    canvas.width = n;
    canvas.height = n;
    const ctx = canvas.getContext('2d');
    const c = n / 2;
    const r = size / 2;
    if (falloff < 0.005) {
      ctx.fillStyle = `rgb(${rgbText})`;
    } else {
      const grad = ctx.createRadialGradient(c, c, 0, c, c, r);
      const hard = 1 - falloff;
      grad.addColorStop(0, `rgb(${rgbText})`);
      for (let i = 0; i <= 10; i++) {
        const d = hard + (1 - hard) * i / 10;
        grad.addColorStop(d, `rgba(${rgbText},${profile(d, falloff)})`);
      }
      ctx.fillStyle = grad;
    }
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.fill();
    return { canvas, half: c, n };
  }

  function grow(rect, x, y, n) {
    if (!rect) return { x0: x, y0: y, x1: x + n, y1: y + n };
    rect.x0 = Math.min(rect.x0, x);
    rect.y0 = Math.min(rect.y0, y);
    rect.x1 = Math.max(rect.x1, x + n);
    rect.y1 = Math.max(rect.y1, y + n);
    return rect;
  }

  /** The whole pixels a rectangle covers inside the picture, or null if none. */
  function pixels(rect) {
    if (!rect) return null;
    const x = Math.max(0, Math.floor(rect.x0));
    const y = Math.max(0, Math.floor(rect.y0));
    const w = Math.min(session.w, Math.ceil(rect.x1)) - x;
    const h = Math.min(session.h, Math.ceil(rect.y1)) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  function dab(x, y) {
    const { canvas, half, n } = stroke.stamp;
    session.strokeCtx.drawImage(canvas, x - half, y - half);
    stroke.bounds = grow(stroke.bounds, x - half, y - half, n);
    stroke.pending = grow(stroke.pending, x - half, y - half, n);
    if (!frame) frame = requestAnimationFrame(flush);
  }

  /** Shows the picture with the stroke so far laid over it, in the part that changed. */
  function flush() {
    frame = 0;
    if (!stroke || !session) return;
    const r = pixels(stroke.pending);
    stroke.pending = null;
    if (!r) return;
    const ctx = session.mainCtx;
    ctx.clearRect(r.x, r.y, r.w, r.h);
    ctx.drawImage(session.base, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    ctx.save();
    ctx.globalAlpha = stroke.alpha;
    ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
    ctx.drawImage(session.stroke, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    ctx.restore();
  }

  function beginStroke(p) {
    const s = settings[tool];
    const erase = tool === 'eraser';
    stroke = {
      erase,
      alpha: erase ? s.strength : s.strength * color.a,
      stamp: makeStamp(s.size, s.falloff, erase ? '0,0,0' : rgb().join(',')),
      // Close enough together that the dabs read as one line.
      step: Math.max(0.5, s.size * 0.06),
      carry: 0,
      last: p,
      bounds: null,
      pending: null,
    };
    dab(p.x, p.y);
  }

  function continueStroke(p) {
    const dx = p.x - stroke.last.x;
    const dy = p.y - stroke.last.y;
    const dist = Math.hypot(dx, dy);
    if (!dist) return;
    let at = stroke.step - stroke.carry;
    while (at <= dist) {
      dab(stroke.last.x + dx * at / dist, stroke.last.y + dy * at / dist);
      at += stroke.step;
    }
    stroke.carry = dist - (at - stroke.step);
    stroke.last = p;
  }

  /** Makes the stroke part of the picture and keeps what was under it for undo. */
  function endStroke() {
    if (!stroke) return;
    stroke.pending = stroke.bounds && { ...stroke.bounds };
    flush();
    const r = pixels(stroke.bounds);
    const painted = !stroke.erase;
    stroke = null;
    if (!r) return;
    const data = session.baseCtx.getImageData(r.x, r.y, r.w, r.h);
    session.baseCtx.clearRect(r.x, r.y, r.w, r.h);
    session.baseCtx.drawImage(session.main, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    session.strokeCtx.clearRect(r.x, r.y, r.w, r.h);
    session.undo.push({ ...r, data });
    session.redo = [];
    session.changed = true;
    let bytes = session.undo.reduce((sum, step) => sum + step.data.data.length, 0);
    while (bytes > HISTORY_BYTES && session.undo.length > 1) bytes -= session.undo.shift().data.data.length;
    if (painted) remember();
    syncButtons();
  }

  /** Swaps a step's pixels with the picture's: the same call undoes it and then redoes it. */
  function swap(step) {
    const now = session.baseCtx.getImageData(step.x, step.y, step.w, step.h);
    session.baseCtx.putImageData(step.data, step.x, step.y);
    step.data = now;
    session.mainCtx.clearRect(step.x, step.y, step.w, step.h);
    session.mainCtx.drawImage(session.base, step.x, step.y, step.w, step.h, step.x, step.y, step.w, step.h);
  }

  function undo() {
    if (!session || stroke || !session.undo.length) return;
    const step = session.undo.pop();
    swap(step);
    session.redo.push(step);
    syncButtons();
  }

  function redo() {
    if (!session || stroke || !session.redo.length) return;
    const step = session.redo.pop();
    swap(step);
    session.undo.push(step);
    syncButtons();
  }

  function syncButtons() {
    $('paintUndo').disabled = !session || !session.undo.length;
    $('paintRedo').disabled = !session || !session.redo.length;
    $('paintApply').disabled = !session || !session.changed || !session.undo.length;
  }

  // ---------------------------------------------------------------- the eyedropper

  /**
   * The colour under the eyedropper: what is seen there (the other layers too, when they are
   * shown), averaged over the tool's size with the centre weighted per its falloff. Null where
   * nothing is painted.
   */
  function sample(p) {
    const s = settings.picker;
    const d = Math.max(1, Math.round(s.size));
    const n = Math.min(48, d);
    const x0 = Math.round(p.x - d / 2);
    const y0 = Math.round(p.y - d / 2);
    const canvas = document.createElement('canvas');
    canvas.width = n;
    canvas.height = n;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const draw = (source, k) => ctx.drawImage(source, x0 * k, y0 * k, d * k, d * k, 0, 0, n, n);
    const around = session.context && $('paintContext').checked;
    if (around) draw($('paintBehind'), session.k);
    ctx.globalAlpha = around ? session.context.opacity : 1;
    draw(session.base, 1);
    ctx.globalAlpha = 1;
    if (around) draw($('paintFront'), session.k);

    const data = ctx.getImageData(0, 0, n, n).data;
    let r = 0, g = 0, b = 0, total = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const dist = n === 1 ? 0 : Math.hypot((i + 0.5) / n - 0.5, (j + 0.5) / n - 0.5) * 2;
        if (dist > 1) continue;
        const at = (j * n + i) * 4;
        // Weighted by alpha too, so a see-through pixel does not drag the colour toward black.
        const weight = Math.max(profile(dist, s.falloff), 0.001) * data[at + 3] / 255;
        r += data[at] * weight;
        g += data[at + 1] * weight;
        b += data[at + 2] * weight;
        total += weight;
      }
    }
    return total < 0.002 ? null : [r / total, g / total, b / total];
  }

  function pick(p) {
    const found = sample(p);
    if (!found) return;
    const mix = settings.picker.strength;
    const now = rgb();
    setRgb(...found.map((value, i) => now[i] + (value - now[i]) * mix));
    drawTip();
  }

  // ---------------------------------------------------------------- the view

  const stageEl = () => $('paintStage');

  function applyView() {
    const el = $('paintView');
    el.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    el.style.setProperty('--check', `${16 / view.scale}px`);
    el.classList.toggle('pixelated', view.scale >= 3);
    $('paintZoom').textContent = `${Math.round(view.scale * 100)}%`;
    updateCursor();
  }

  /** Shows the whole picture, centred. */
  function fit() {
    if (!session) return;
    const rect = stageEl().getBoundingClientRect();
    view.auto = true;
    if (rect.width < 40 || rect.height < 40) return;
    view.scale = Math.min((rect.width - 24) / session.w, (rect.height - 24) / session.h, 8);
    view.x = (rect.width - session.w * view.scale) / 2;
    view.y = (rect.height - session.h * view.scale) / 2;
    applyView();
  }

  /** Zooms by `factor`, keeping the point at (cx, cy) on the stage where it is. */
  function zoomAt(cx, cy, factor) {
    const next = clamp(view.scale * factor, 0.02, 32);
    const k = next / view.scale;
    view.x = cx - (cx - view.x) * k;
    view.y = cy - (cy - view.y) * k;
    view.scale = next;
    view.auto = false;
    applyView();
  }

  function zoomCentre(factor) {
    const rect = stageEl().getBoundingClientRect();
    zoomAt(rect.width / 2, rect.height / 2, factor);
  }

  /** The pointer's place on the stage and in the picture's pixels. Null while the stage has no size. */
  function pointAt(event) {
    const rect = stageEl().getBoundingClientRect();
    if (!rect.width || !rect.height || !session) return null;
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    return { sx, sy, x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale };
  }

  let lastPointer = null;

  /** The ring that shows how large the tool is on the picture. */
  function updateCursor() {
    const ring = $('paintCursor');
    if (!session || !lastPointer || pan) {
      ring.hidden = true;
      return;
    }
    const size = Math.max(6, settings[picking ? 'picker' : tool].size * view.scale);
    ring.hidden = false;
    ring.style.width = `${size}px`;
    ring.style.height = `${size}px`;
    ring.style.left = `${lastPointer.sx - size / 2}px`;
    ring.style.top = `${lastPointer.sy - size / 2}px`;
  }

  function onPointerDown(event) {
    const p = pointAt(event);
    if (!p || stroke || pan) return;
    stageEl().setPointerCapture(event.pointerId);
    lastPointer = p;
    if (event.button === 1 || spaceDown) {
      event.preventDefault();
      pan = { sx: p.sx, sy: p.sy, x: view.x, y: view.y };
      stageEl().classList.add('panning');
    } else if (event.button === 2 || event.altKey || tool === 'picker') {
      picking = true;
      pick(p);
    } else if (event.button === 0) {
      beginStroke(p);
    }
    updateCursor();
  }

  function onPointerMove(event) {
    const p = pointAt(event);
    if (!p) return;
    lastPointer = p;
    if (pan) {
      view.x = pan.x + p.sx - pan.sx;
      view.y = pan.y + p.sy - pan.sy;
      view.auto = false;
      applyView();
      return;
    }
    if (stroke) {
      // Every sample the browser collected since the last event, for a smooth line on fast moves.
      const events = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
      for (const e of events.length ? events : [event]) {
        const q = pointAt(e);
        if (q) continueStroke(q);
      }
    } else if (picking) {
      pick(p);
    }
    updateCursor();
  }

  function onPointerUp() {
    if (pan) {
      pan = null;
      stageEl().classList.remove('panning');
    }
    if (stroke) endStroke();
    picking = false;
    updateCursor();
  }

  // ---------------------------------------------------------------- opening and closing

  function makeCanvas(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return canvas;
  }

  function showContext() {
    const on = !!session && !!session.context && $('paintContext').checked;
    $('paintBehind').hidden = !on;
    $('paintFront').hidden = !on;
    $('paintView').classList.toggle('in-context', on);
    $('paintCanvas').style.opacity = on ? String(session.context.opacity) : '';
  }

  /** Lets go of the picture and its undo steps. */
  function reset() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    session = null;
    stroke = null;
    pan = null;
    picking = false;
    spaceDown = false;
    lastPointer = null;
    for (const id of ['paintCanvas', 'paintBehind', 'paintFront']) {
      $(id).width = 1;
      $(id).height = 1;
    }
    syncButtons();
    updateCursor();
  }

  /** Closes the dialog; with `ask`, only after confirming that unapplied painting may go. */
  function close(ask) {
    if (ask && session && session.changed && session.undo.length &&
        !window.confirm(t`還沒套用到圖層,現在關閉的話這次畫的內容會不見。要關閉嗎?`)) return;
    if ($('paintDialog').open) $('paintDialog').close();
    // Not left to the dialog's "close" event: some web views never fire it.
    reset();
  }

  async function apply() {
    if (!session || !session.changed || stroke) return;
    const editor = window.spatialEditor;
    const { layerId, base, name } = session;
    $('paintApply').disabled = true;
    try {
      await editor.paint.apply(layerId, base);
      editor.toast(t`已把修改套用到「${name}」。`);
      close(false);
    } catch (error) {
      editor.toast(error.message, true);
      syncButtons();
    }
  }

  /** Opens the dialog on a layer's picture. */
  function open(layerId) {
    const editor = window.spatialEditor;
    let problem;
    try {
      problem = editor.paint.problem(layerId);
    } catch (error) {
      problem = error.message;
    }
    if (problem) {
      editor.toast(problem, true);
      return;
    }
    reset();
    const picture = editor.paint.picture(layerId);
    const { w, h } = picture;
    const main = $('paintCanvas');
    main.width = w;
    main.height = h;
    const base = makeCanvas(w, h);
    const strokeCanvas = makeCanvas(w, h);
    session = {
      layerId, w, h, name: picture.name,
      main, mainCtx: main.getContext('2d'),
      base, baseCtx: base.getContext('2d', { willReadFrequently: true }),
      stroke: strokeCanvas, strokeCtx: strokeCanvas.getContext('2d'),
      undo: [], redo: [], changed: false,
      k: Math.min(1, CONTEXT_SIDE / Math.max(w, h)),
      context: null,
    };
    session.baseCtx.drawImage(picture.el, 0, 0, w, h);
    session.mainCtx.drawImage(base, 0, 0);

    // The rest of the wallpaper around it, so the painting can be judged in place.
    try {
      const context = editor.paint.context(layerId, session.k);
      for (const [id, source] of [['paintBehind', context.behind], ['paintFront', context.front]]) {
        $(id).width = source.width;
        $(id).height = source.height;
        $(id).getContext('2d').drawImage(source, 0, 0);
      }
      session.context = context;
    } catch (error) {
      session.context = null;
    }
    $('paintContextRow').hidden = !session.context;

    $('paintView').style.width = `${w}px`;
    $('paintView').style.height = `${h}px`;
    $('paintTitle').textContent = t`直接編輯圖層「${picture.name}」`;
    $('paintInfo').textContent = t`${w} × ${h} 像素`;
    showContext();
    syncButtons();
    // showModal() on an open dialog throws.
    if (!$('paintDialog').open) $('paintDialog').showModal();
    fit();
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isTyping(target) {
    return target && (target.tagName === 'INPUT' && target.type !== 'range' && target.type !== 'checkbox');
  }

  function build() {
    load();
    const stage = stageEl();
    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointercancel', onPointerUp);
    stage.addEventListener('pointerleave', () => {
      if (stroke || pan || picking) return;
      lastPointer = null;
      updateCursor();
    });
    stage.addEventListener('contextmenu', (event) => event.preventDefault());
    stage.addEventListener('wheel', (event) => {
      const p = pointAt(event);
      if (!p) return;
      event.preventDefault();
      zoomAt(p.sx, p.sy, Math.exp(-event.deltaY * 0.0015));
    }, { passive: false });
    // Keeps the picture fitted while the window changes, until the person zooms or pans.
    if (window.ResizeObserver) new ResizeObserver(() => { if (session && view.auto) fit(); }).observe(stage);

    document.querySelectorAll('#paintTools [data-tool]').forEach((button) => {
      button.addEventListener('click', () => setTool(button.dataset.tool));
    });

    $('paintSize').addEventListener('input', () => setSize(sliderToSize(Number($('paintSize').value))));
    $('paintSizeNum').addEventListener('input', () => {
      if (Number($('paintSizeNum').value) >= 1) setSize(Number($('paintSizeNum').value));
    });
    for (const [key, id] of [['strength', 'paintStrength'], ['falloff', 'paintFalloff']]) {
      const min = key === 'strength' ? 1 : 0;
      for (const input of [$(id), $(`${id}Num`)]) {
        input.addEventListener('input', () => {
          if (input.value === '') return;
          settings[tool][key] = clamp(Math.round(Number(input.value)) || 0, min, 100) / 100;
          syncSettings();
        });
      }
    }
    // A number left half-typed or out of range snaps back to what is in use.
    for (const id of ['paintSizeNum', 'paintStrengthNum', 'paintFalloffNum', 'paintAlphaNum', 'paintHex']) {
      $(id).addEventListener('blur', () => {
        syncSettings();
        syncColor();
      });
    }

    dragOn($('paintSV'), (x, y) => {
      color.s = x;
      color.v = 1 - y;
    });
    dragOn($('paintHue'), (x) => {
      color.h = x * 360;
    });
    dragOn($('paintAlpha'), (x) => {
      color.a = Math.round(x * 100) / 100;
    });
    for (const id of ['paintSV', 'paintHue', 'paintAlpha']) $(id).addEventListener('pointerup', drawTip);
    $('paintHex').addEventListener('input', () => {
      const c = parseHex($('paintHex').value);
      if (!c) return;
      if (c.a !== null) color.a = c.a;
      setRgb(c.r, c.g, c.b);
      drawTip();
    });
    $('paintAlphaNum').addEventListener('input', () => {
      if ($('paintAlphaNum').value === '') return;
      color.a = clamp(Math.round(Number($('paintAlphaNum').value)) || 0, 0, 100) / 100;
      syncColor();
      drawTip();
    });

    $('paintContext').addEventListener('change', showContext);
    $('paintZoomIn').addEventListener('click', () => zoomCentre(1.25));
    $('paintZoomOut').addEventListener('click', () => zoomCentre(0.8));
    $('paintFit').addEventListener('click', fit);
    $('paintActual').addEventListener('click', () => zoomCentre(1 / view.scale));
    $('paintUndo').addEventListener('click', undo);
    $('paintRedo').addEventListener('click', redo);
    $('paintCancel').addEventListener('click', () => close(true));
    $('paintApply').addEventListener('click', apply);

    const dialog = $('paintDialog');
    // Esc asks first when there is painting to lose.
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close(true);
    });
    dialog.addEventListener('close', reset);
    dialog.addEventListener('keydown', (event) => {
      // The editor's own shortcuts (its undo above all) must not act behind the dialog.
      event.stopPropagation();
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === 'z') {
        if (isTyping(event.target)) return;
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        redo();
        return;
      }
      if (mod || isTyping(event.target)) return;
      if (event.key === ' ') {
        // Held to drag the picture around; also keeps a focused button from being pressed.
        event.preventDefault();
        spaceDown = true;
        stageEl().classList.add('can-pan');
      } else if (key === 'b') setTool('brush');
      else if (key === 'e') setTool('eraser');
      else if (key === 'i') setTool('picker');
      else if (event.key === '[') setSize(settings[tool].size / 1.15 - 0.5);
      else if (event.key === ']') setSize(settings[tool].size * 1.15 + 0.5);
      else if (event.key === '0') fit();
      else if (event.key === '1') zoomCentre(1 / view.scale);
    });
    dialog.addEventListener('keyup', (event) => {
      event.stopPropagation();
      if (event.key === ' ') {
        spaceDown = false;
        stageEl().classList.remove('can-pan');
      }
    });

    renderRecent();
    syncColor();
    setTool('brush');
    syncButtons();
  }

  build();

  // `state` is for scripted use (tests): what the dialog is holding.
  window.WallPaint = {
    open,
    state: () => ({
      open: !!session,
      tool,
      settings: JSON.parse(JSON.stringify(settings)),
      color: { ...color, hex: hex8() },
      undo: session ? session.undo.length : 0,
      redo: session ? session.redo.length : 0,
      changed: !!session && session.changed,
      size: session ? [session.w, session.h] : null,
      scale: view.scale,
    }),
  };
})();
