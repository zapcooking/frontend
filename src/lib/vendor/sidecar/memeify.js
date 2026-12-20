// @ts-nocheck — vendored from upstream composer core; do not type-check the upstream copy.
// See README.md in this directory for the sync rules.
// Sidecar Memeify — client-side meme caption, crop, rotate, and resize/compression editor for staged images (including local animated GIFs).
//
// Runs entirely in the browser on top of SidecarCore's staged-media store (composer-core.js):
// edits are non-destructive (originalBlob + structured state live alongside the rendered blob
// in IndexedDB until the user posts or manually uploads), use only Sidecar's bundled local
// fonts (zero external requests), and bake an EXIF-free canvas capped at 2048px (or 640px / 200
// frames for animated GIFs) with no forced watermarks.
(() => {
  'use strict';

  const MEMEABLE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  const MAX_BOXES = 5;
  const DEFAULT_SIZE = 0.095;
  const MIN_SIZE = 0.04;
  const MAX_SIZE = 0.24;
  const DEFAULT_WIDTH = 0.92;
  const MIN_WIDTH = 0.2;
  const MAX_WIDTH = 0.96;
  const SIZE_STEP = 0.014;
  const MIN_BOX_X = 0.06;
  const MAX_BOX_X = 0.94;
  const MIN_BOX_Y = 0.06;
  // Allow y all the way to the bottom edge; measureBoxLayout clamps the pixel center using
  // bottomOverhang so built-in vertical box padding + descender slack can overlap the bottom
  // frame edge without letting captions leave the image.
  const MAX_BOX_Y = 1;
  const MEME_ALIGNS = ['left', 'center', 'right'];
  const ALIGN_SET = new Set(MEME_ALIGNS);
  const SPAWN_SPOTS = [0.86, 0.14, 0.5, 0.32, 0.68];
  // Alignment guides for dragging caption boxes: horizontal center (x = 0.5) plus
  // vertical center (y = 0.5) and upper/lower thirds (y = 1/3, 2/3).
  const SNAP_GUIDES_X = [0.5];
  const SNAP_GUIDES_Y = [1 / 3, 0.5, 2 / 3];
  const SNAP_THRESHOLD_PX = 8;

  // Guardrails for image and crop geometry. Images below MIN_DIM on either side cannot be
  // edited (cropping cannot enlarge them); images wider than 3:1 or taller than 1:3 open in
  // Crop mode with a valid centered frame pre-fitted; rendered output caps at 2048px for
  // static photos and 640px / 200 frames for animated GIFs so encode time and uploads stay fast.
  const MIN_DIM = 200;
  const MAX_RATIO = 3;
  const RATIO_EPS = 0.015;
  const MAX_EXPORT_EDGE = 2048;
  const MAX_GIF_EXPORT_EDGE = 640;
  const MAX_GIF_FRAMES = 200;
  const MAX_GIF_BYTES = 25 * 1024 * 1024;
  const DEFAULT_QUALITY = 0.92;
  const MIN_QUALITY = 0.30;
  const MAX_QUALITY = 0.95;
  const OUTPUT_FORMATS = ['auto', 'image/webp', 'image/jpeg', 'image/png'];
  const OUTPUT_FORMAT_SET = new Set(['image/webp', 'image/jpeg', 'image/png']);
  const SIZE_PRESETS = [null, 1600, 1200, 800, 600];
  const GIF_SIZE_PRESETS = [null, 480, 360, 240];
  const GIF_COLOR_PRESETS = [256, 128, 64];
  const MIN_SIZE_ZOOM = 1;
  const MAX_SIZE_ZOOM = 8;
  const SIZE_ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8];

  const CROP_PRESETS = [
    { id: 'free', ratio: null },
    { id: '1:1', ratio: 1 },
    { id: '4:5', ratio: 4 / 5 },
    { id: '16:9', ratio: 16 / 9 },
  ];

  const MORE_CROP_PRESETS = [
    { id: '4:3', ratio: 4 / 3 },
    { id: '3:2', ratio: 3 / 2 },
    { id: '2:1', ratio: 2 / 1 },
    { id: '3:1', ratio: 3 / 1 },
    { id: '3:4', ratio: 3 / 4 },
    { id: '2:3', ratio: 2 / 3 },
    { id: '9:16', ratio: 9 / 16 },
    { id: '1:2', ratio: 1 / 2 },
  ];

  const ALL_CROP_PRESETS = [...CROP_PRESETS, ...MORE_CROP_PRESETS];

  // Every font here is already bundled in fonts/ and declared in fonts.css.
  const ADJUST_FIELDS = [
    { key: 'brightness', label: 'Brightness', min: -100, max: 100, def: 0 },
    { key: 'contrast', label: 'Contrast', min: -100, max: 100, def: 0 },
    { key: 'saturation', label: 'Saturation', min: -100, max: 100, def: 0 },
    { key: 'warmth', label: 'Warmth', min: -100, max: 100, def: 0 },
    { key: 'vignette', label: 'Vignette', min: 0, max: 100, def: 0 },
    { key: 'sharpness', label: 'Sharpness', min: 0, max: 100, def: 0 },
  ];

  // Darkroom sepia variants (exact monotonic quadratic Bezier LUTs from Sidecar #837).
  const SEPIA_TONES = [
    { id: 'classic', label: 'Classic', swatch: '#8e6c4a', shadow: [24, 15, 8], mid: [142, 108, 74], highlight: [250, 240, 222] },
    { id: 'warm', label: 'Amber', swatch: '#a67236', shadow: [30, 14, 5], mid: [166, 114, 54], highlight: [255, 238, 198] },
    { id: 'faded', label: 'Faded', swatch: '#988670', shadow: [54, 44, 36], mid: [152, 134, 112], highlight: [244, 234, 214] },
    { id: 'deep', label: 'Espresso', swatch: '#76563e', shadow: [12, 7, 4], mid: [118, 86, 62], highlight: [246, 236, 220] },
  ];
  const SEPIA_TONE_SET = new Set(SEPIA_TONES.map((tone) => tone.id));
  const SEPIA_TONE_LUTS = new Map();
  for (const tone of SEPIA_TONES) {
    const lut = new Uint8Array(256 * 3);
    const [sr, sg, sb] = tone.shadow;
    const [mr, mg, mb] = tone.mid;
    const [hr, hg, hb] = tone.highlight;
    for (let i = 0; i < 256; i++) {
      const u = i / 255;
      const inv = 1 - u;
      const w0 = inv * inv;
      const w1 = 2 * inv * u;
      const w2 = u * u;
      lut[i * 3] = Math.min(255, Math.max(0, Math.round(w0 * sr + w1 * mr + w2 * hr)));
      lut[i * 3 + 1] = Math.min(255, Math.max(0, Math.round(w0 * sg + w1 * mg + w2 * hg)));
      lut[i * 3 + 2] = Math.min(255, Math.max(0, Math.round(w0 * sb + w1 * mb + w2 * hb)));
    }
    SEPIA_TONE_LUTS.set(tone.id, lut);
  }

  const MEME_FONTS = [
    { id: 'oswald', label: 'Oswald', family: 'Oswald', weight: 700 },
    { id: 'manrope', label: 'Manrope', family: 'Manrope', weight: 700 },
    { id: 'rowdies', label: 'Rowdies', family: 'Rowdies', weight: 700 },
    { id: 'comic-neue', label: 'Comic Neue', family: 'Comic Neue', weight: 700 },
    { id: 'syncopate', label: 'Syncopate', family: 'Syncopate', weight: 700 },
    { id: 'crafty-girls', label: 'Crafty Girls', family: 'Crafty Girls', weight: 400 },
    { id: 'croissant-one', label: 'Croissant One', family: 'Croissant One', weight: 400 },
    { id: 'homemade-apple', label: 'Homemade Apple', family: 'Homemade Apple', weight: 400 },
    { id: 'delicious-handrawn', label: 'Delicious Handrawn', family: 'Delicious Handrawn', weight: 400 },
    { id: 'cookie', label: 'Cookie', family: 'Cookie', weight: 400 },
    { id: 'cutive-mono', label: 'Cutive Mono', family: 'Cutive Mono', weight: 400 },
  ];

  const MEME_INKS = [
    { id: 'white', fill: '#ffffff', stroke: '#000000' },
    { id: 'black', fill: '#111111', stroke: '#ffffff' },
    { id: 'yellow', fill: '#ffd83d', stroke: '#000000' },
  ];

  const FONT_BY_ID = new Map(MEME_FONTS.map((f) => [f.id, f]));
  const INK_BY_ID = new Map(MEME_INKS.map((k) => [k.id, k]));

  const t = (typeof window !== 'undefined' && window.SidecarI18n && typeof window.SidecarI18n.t === 'function')
    ? window.SidecarI18n.t
    : (s) => s;

  function fontFor(id) {
    return FONT_BY_ID.get(id) || MEME_FONTS[0];
  }

  function inkFor(id) {
    return INK_BY_ID.get(id) || MEME_INKS[0];
  }

  // Only staged local images (JPEG/PNG/WebP/GIF) can be edited; remote GIF-picker URLs,
  // videos, quotes, and already-uploaded URL slots are excluded.
  function isMemeable(m) {
    return !!(m && m.localId && !m.url && !m.isVideo && !m.quote && MEMEABLE_MIMES.has(m.mime));
  }

  function clamp(n, lo, hi) {
    const v = Number(n);
    if (!Number.isFinite(v)) return lo;
    return Math.min(hi, Math.max(lo, v));
  }

  // ---- Rotation, crop, and dimension guardrails ----

  function normalizeRotate(deg) {
    const n = Number(deg);
    if (!Number.isFinite(n)) return 0;
    const snapped = ((Math.round(n / 90) * 90) % 360 + 360) % 360;
    return snapped;
  }

  function rotatedDimensions(w, h, rotate) {
    const r = normalizeRotate(rotate);
    const width = Math.max(0, Math.round(Number(w) || 0));
    const height = Math.max(0, Math.round(Number(h) || 0));
    return (r === 90 || r === 270) ? { width: height, height: width } : { width, height };
  }

  function normalizeCrop(crop) {
    if (!crop || typeof crop !== 'object') return null;
    const x = clamp(crop.x, 0, 1);
    const y = clamp(crop.y, 0, 1);
    const w = clamp(crop.w, 0.01, 1);
    const h = clamp(crop.h, 0.01, 1);
    const nx = clamp(x, 0, Math.max(0, 1 - w));
    const ny = clamp(y, 0, Math.max(0, 1 - h));
    const nw = Math.min(w, 1 - nx);
    const nh = Math.min(h, 1 - ny);
    if (nx <= 0.001 && ny <= 0.001 && nw >= 0.999 && nh >= 0.999) return null;
    return { x: nx, y: ny, w: nw, h: nh };
  }

  function hasCrop(crop) {
    return !!normalizeCrop(crop);
  }

  function rotateCropRect(crop, deltaDeg) {
    const c = normalizeCrop(crop);
    if (!c) return null;
    const step = ((Math.round(Number(deltaDeg) / 90) * 90) % 360 + 360) % 360;
    if (step === 90) {
      return normalizeCrop({ x: 1 - (c.y + c.h), y: c.x, w: c.h, h: c.w });
    }
    if (step === 270) {
      return normalizeCrop({ x: c.y, y: 1 - (c.x + c.w), w: c.h, h: c.w });
    }
    if (step === 180) {
      return normalizeCrop({ x: 1 - (c.x + c.w), y: 1 - (c.y + c.h), w: c.w, h: c.h });
    }
    return c;
  }

  function croppedPixelRect(rotW, rotH, crop) {
    const rw = Math.max(1, Math.round(Number(rotW) || 1));
    const rh = Math.max(1, Math.round(Number(rotH) || 1));
    const c = normalizeCrop(crop);
    if (!c) return { sx: 0, sy: 0, sw: rw, sh: rh };
    const sx = clamp(Math.round(c.x * rw), 0, rw - 1);
    const sy = clamp(Math.round(c.y * rh), 0, rh - 1);
    const sw = clamp(Math.round(c.w * rw), 1, rw - sx);
    const sh = clamp(Math.round(c.h * rh), 1, rh - sy);
    return { sx, sy, sw, sh };
  }

  function exportDimensions(sw, sh, maxEdge = MAX_EXPORT_EDGE) {
    const w = Math.max(1, Math.round(Number(sw) || 1));
    const h = Math.max(1, Math.round(Number(sh) || 1));
    const cap = Math.max(1, Math.round(Number(maxEdge) || MAX_EXPORT_EDGE));
    const edge = Math.max(w, h);
    if (edge <= cap) return { width: w, height: h };
    const scale = cap / edge;
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
    };
  }

  function normalizeOutput(output, { isGif = null } = {}) {
    if (!output || typeof output !== 'object') return null;
    const cap = isGif === true ? MAX_GIF_EXPORT_EDGE : MAX_EXPORT_EDGE;
    const out = {};

    const rawEdge = Number(output.maxEdge);
    if (Number.isFinite(rawEdge) && rawEdge > 0) {
      const edge = Math.round(rawEdge);
      if (edge >= MIN_DIM && edge <= cap) out.maxEdge = edge;
    }

    if (isGif !== true) {
      if (OUTPUT_FORMAT_SET.has(output.format)) {
        out.format = output.format;
      }
      if (out.format !== 'image/png' && output.quality != null && output.quality !== '') {
        const rawQ = Number(output.quality);
        if (Number.isFinite(rawQ)) {
          const q = Math.round(clamp(rawQ, MIN_QUALITY, MAX_QUALITY) * 100) / 100;
          if (Math.abs(q - DEFAULT_QUALITY) >= 0.005) out.quality = q;
        }
      }
    }

    if (isGif !== false) {
      const rawColors = Number(output.gifColors);
      if (rawColors === 64 || rawColors === 128) out.gifColors = rawColors;
      if (output.gifHalfFps === true) out.gifHalfFps = true;
    }

    return Object.keys(out).length ? out : null;
  }

  function hasOutputEdits(output, opts) {
    return normalizeOutput(output, opts) !== null;
  }

  // Smallest longest-edge target that still keeps both dimensions >= MIN_DIM (unless the
  // cropped source itself is already smaller).
  function minAllowedMaxEdge(sw, sh) {
    const w = Math.max(1, Math.round(Number(sw) || 1));
    const h = Math.max(1, Math.round(Number(sh) || 1));
    const minSide = Math.min(w, h);
    const maxSide = Math.max(w, h);
    if (minSide <= MIN_DIM) return maxSide;
    return Math.min(maxSide, Math.ceil((maxSide * MIN_DIM) / minSide));
  }

  // Scales w × h so its longest edge is exactly `edge`, up or down, keeping the aspect ratio.
  function scaleToEdge(w, h, edge) {
    const longest = Math.max(w, h);
    if (edge === longest) return { width: w, height: h };
    const scale = edge / longest;
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
    };
  }

  // The range a user-chosen longest edge may take for this crop: no lower than keeps both
  // sides >= MIN_DIM, no higher than the format cap (2048px static / 640px GIF), so a small
  // image can be enlarged as well as reduced.
  function outputEdgeRange(base, defaultCap) {
    const baseMax = Math.max(base.width, base.height);
    const cap = Math.max(baseMax, Math.round(Number(defaultCap) || MAX_EXPORT_EDGE));
    const minEdge = Math.min(baseMax, minAllowedMaxEdge(base.width, base.height));
    return { baseMax, minEdge, maxEdge: cap };
  }

  // Applies the default format cap and any user-chosen maxEdge, which may enlarge the image
  // up to that cap or reduce it down to the MIN_DIM floor.
  function resolveOutputDimensions(sw, sh, output, defaultCap = MAX_EXPORT_EDGE) {
    const base = exportDimensions(sw, sh, defaultCap);
    const norm = normalizeOutput(output);
    if (!norm || !norm.maxEdge) return base;
    const range = outputEdgeRange(base, defaultCap);
    const target = clamp(norm.maxEdge, range.minEdge, range.maxEdge);
    return scaleToEdge(base.width, base.height, target);
  }

  // Longest edge for a typed width or height; null means the original size.
  function maxEdgeForSide(sw, sh, target, axis, defaultCap) {
    const base = exportDimensions(sw, sh, defaultCap);
    const v = Math.round(Number(target) || 0);
    if (!(v > 0)) return null;
    const range = outputEdgeRange(base, defaultCap);
    const side = axis === 'w' ? base.width : base.height;
    const edge = clamp(Math.round(range.baseMax * (v / side)), range.minEdge, range.maxEdge);
    return edge === range.baseMax ? null : edge;
  }

  // The longest edge that doubles this crop, or null when doubling would pass the format
  // cap: an image that large already displays well, so 2× is not offered.
  function doubleEdge(sw, sh, defaultCap = MAX_EXPORT_EDGE) {
    const base = exportDimensions(sw, sh, defaultCap);
    const edge = Math.max(base.width, base.height) * 2;
    return edge <= Math.round(Number(defaultCap) || MAX_EXPORT_EDGE) ? edge : null;
  }

  function maxEdgeForWidth(sw, sh, targetW, defaultCap = MAX_EXPORT_EDGE) {
    return maxEdgeForSide(sw, sh, targetW, 'w', defaultCap);
  }

  function maxEdgeForHeight(sw, sh, targetH, defaultCap = MAX_EXPORT_EDGE) {
    return maxEdgeForSide(sw, sh, targetH, 'h', defaultCap);
  }

  function resolveStaticFormat(sourceType, keepAlpha, requestedFormat) {
    if (OUTPUT_FORMAT_SET.has(requestedFormat)) return requestedFormat;
    return keepAlpha ? (sourceType === 'image/webp' ? 'image/webp' : 'image/png') : 'image/jpeg';
  }

  // Drops every other frame while merging its delay into the kept neighbor so total
  // playback duration stays identical at roughly half the frame count.
  function thinGifFrames(frames) {
    if (!Array.isArray(frames) || frames.length < 4) return frames || [];
    const thinned = [];
    for (let i = 0; i < frames.length; i += 2) {
      const f = frames[i];
      const next = frames[i + 1];
      const delayMs = (Number(f.delayMs) || 100) + (next ? (Number(next.delayMs) || 100) : 0);
      thinned.push({ rgba: f.rgba, delayMs });
    }
    return thinned;
  }

  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return Math.round(n) + ' B';
    if (n < 1024 * 1024) {
      const kb = n / 1024;
      return (kb < 10 ? kb.toFixed(1).replace(/\.0$/, '') : Math.round(kb)) + ' KB';
    }
    return (n / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '') + ' MB';
  }

  function computeArtboardFit(canvasW, canvasH, srcW, srcH, padPx = 0) {
    const cw = Math.max(1, Number(canvasW) || 1);
    const ch = Math.max(1, Number(canvasH) || 1);
    const sw = Math.max(1, Number(srcW) || 1);
    const sh = Math.max(1, Number(srcH) || 1);
    const pad = clamp(Number(padPx) || 0, 0, Math.min(cw, ch) * 0.25);
    const fitW = Math.max(1, cw - pad * 2);
    const fitH = Math.max(1, ch - pad * 2);
    const fitScale = Math.min(fitW / sw, fitH / sh);
    return {
      fitScale,
      visW: cw / (sw * fitScale),
      visH: ch / (sh * fitScale),
    };
  }

  function clampZoomViewport(zoom, panX, panY, bounds) {
    const z = clamp(Number.isFinite(zoom) ? zoom : MIN_SIZE_ZOOM, MIN_SIZE_ZOOM, MAX_SIZE_ZOOM);
    if (z <= MIN_SIZE_ZOOM + 0.001) return { zoom: MIN_SIZE_ZOOM, panX: 0.5, panY: 0.5 };
    const baseVisW = (bounds && Number.isFinite(bounds.visW) && bounds.visW > 0) ? bounds.visW : 1;
    const baseVisH = (bounds && Number.isFinite(bounds.visH) && bounds.visH > 0) ? bounds.visH : 1;
    const visW = baseVisW / z;
    const visH = baseVisH / z;
    const x = visW >= 1 ? 0.5 : clamp(Number.isFinite(panX) ? panX : 0.5, visW / 2, 1 - visW / 2);
    const y = visH >= 1 ? 0.5 : clamp(Number.isFinite(panY) ? panY : 0.5, visH / 2, 1 - visH / 2);
    return { zoom: z, panX: x, panY: y };
  }

  // Changes zoom while keeping the normalized artboard point (focusX, focusY) anchored on the same image pixel.
  function zoomViewportAt(vp, nextZoom, focusX = 0.5, focusY = 0.5, bounds) {
    const cur = clampZoomViewport(vp && vp.zoom, vp && vp.panX, vp && vp.panY, bounds);
    const z2 = clamp(Number.isFinite(nextZoom) ? nextZoom : MIN_SIZE_ZOOM, MIN_SIZE_ZOOM, MAX_SIZE_ZOOM);
    if (z2 <= MIN_SIZE_ZOOM + 0.001) return { zoom: MIN_SIZE_ZOOM, panX: 0.5, panY: 0.5 };
    const baseVisW = (bounds && Number.isFinite(bounds.visW) && bounds.visW > 0) ? bounds.visW : 1;
    const baseVisH = (bounds && Number.isFinite(bounds.visH) && bounds.visH > 0) ? bounds.visH : 1;
    const fx = clamp(Number.isFinite(focusX) ? focusX : 0.5, 0, 1);
    const fy = clamp(Number.isFinite(focusY) ? focusY : 0.5, 0, 1);
    const curVisW = baseVisW / cur.zoom;
    const curVisH = baseVisH / cur.zoom;
    const nextVisW = baseVisW / z2;
    const nextVisH = baseVisH / z2;
    const imgX = clamp(cur.panX + (fx - 0.5) * curVisW, 0, 1);
    const imgY = clamp(cur.panY + (fy - 0.5) * curVisH, 0, 1);
    const panX = imgX - (fx - 0.5) * nextVisW;
    const panY = imgY - (fy - 0.5) * nextVisH;
    return clampZoomViewport(z2, panX, panY, bounds);
  }

  function stepZoomLevel(currentZoom, dir) {
    const z = clamp(Number.isFinite(currentZoom) ? currentZoom : MIN_SIZE_ZOOM, MIN_SIZE_ZOOM, MAX_SIZE_ZOOM);
    if (dir > 0) {
      for (const s of SIZE_ZOOM_STEPS) {
        if (s > z + 0.05) return s;
      }
      return MAX_SIZE_ZOOM;
    }
    for (let i = SIZE_ZOOM_STEPS.length - 1; i >= 0; i--) {
      if (SIZE_ZOOM_STEPS[i] < z - 0.05) return SIZE_ZOOM_STEPS[i];
    }
    return MIN_SIZE_ZOOM;
  }

  function formatZoomLabel(zoom) {
    const z = clamp(Number.isFinite(zoom) ? zoom : MIN_SIZE_ZOOM, MIN_SIZE_ZOOM, MAX_SIZE_ZOOM);
    if (z <= MIN_SIZE_ZOOM + 0.001) return 'Fit';
    return (Math.round(z * 10) / 10).toFixed(1).replace(/\.0$/, '') + '×';
  }

  function validateDimensions(w, h) {
    const width = Math.round(Number(w) || 0);
    const height = Math.round(Number(h) || 0);
    if (!(width > 0 && height > 0)) return { ok: false, reason: 'invalid', width, height, ratio: 0 };
    if (Math.min(width, height) < MIN_DIM) {
      return { ok: false, reason: 'too-small', width, height, ratio: Math.max(width / height, height / width) };
    }
    const ratio = Math.max(width / height, height / width);
    if (ratio > MAX_RATIO + RATIO_EPS) {
      return { ok: false, reason: width > height ? 'too-wide' : 'too-tall', width, height, ratio };
    }
    return { ok: true, reason: 'ok', width, height, ratio };
  }

  function fitCropToRatio(rotW, rotH, targetRatio) {
    const rw = Math.max(1, Number(rotW) || 1);
    const rh = Math.max(1, Number(rotH) || 1);
    const ratio = Number(targetRatio);
    if (!(ratio > 0)) return { x: 0, y: 0, w: 1, h: 1 };
    let wPx;
    let hPx;
    if (rw / rh > ratio) {
      hPx = rh;
      wPx = Math.min(rw, Math.floor(rh * ratio));
    } else {
      wPx = rw;
      hPx = Math.min(rh, Math.floor(rw / ratio));
    }
    const w = clamp(wPx / rw, 0.01, 1);
    const h = clamp(hPx / rh, 0.01, 1);
    return {
      x: clamp((1 - w) / 2, 0, 1 - w),
      y: clamp((1 - h) / 2, 0, 1 - h),
      w,
      h,
    };
  }

  function canFitCropPreset(rotW, rotH, targetRatio) {
    if (!(Number(targetRatio) > 0)) return true;
    const fitted = normalizeCrop(fitCropToRatio(rotW, rotH, targetRatio));
    const px = croppedPixelRect(rotW, rotH, fitted);
    return validateDimensions(px.sw, px.sh).ok;
  }

  function autoCropForRatio(rotW, rotH) {
    const check = validateDimensions(rotW, rotH);
    if (check.ok || check.reason === 'too-small' || check.reason === 'invalid') return null;
    return check.reason === 'too-wide'
      ? fitCropToRatio(rotW, rotH, MAX_RATIO)
      : fitCropToRatio(rotW, rotH, 1 / MAX_RATIO);
  }

  // ---- Text boxes ----

  function normalizeAlign(align) {
    return ALIGN_SET.has(align) ? align : 'center';
  }

  function clampBox(box) {
    const src = box || {};
    return {
      id: String(src.id || 'b1'),
      text: typeof src.text === 'string' ? src.text.slice(0, 400) : '',
      x: clamp(src.x != null ? src.x : 0.5, MIN_BOX_X, MAX_BOX_X),
      y: clamp(src.y != null ? src.y : 0.86, MIN_BOX_Y, MAX_BOX_Y),
      w: clamp(src.w != null ? src.w : DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH),
      size: clamp(src.size != null ? src.size : DEFAULT_SIZE, MIN_SIZE, MAX_SIZE),
      font: fontFor(src.font).id,
      ink: inkFor(src.ink).id,
      align: normalizeAlign(src.align),
      caps: src.caps !== false,
    };
  }

  // First box spawns near the bottom (classic meme caption spot); second near the top;
  // additional boxes step through the middle so they never stack invisibly on top of each other.
  function pickSpawnY(existing) {
    const used = (existing || []).map((b) => b.y);
    for (const y of SPAWN_SPOTS) {
      if (used.every((u) => Math.abs(u - y) > 0.09)) return y;
    }
    return 0.5;
  }

  let boxSeq = 1;
  function createBox(existing, overrides) {
    // Avoid colliding with IDs carried in from another page (e.g. panel -> full-size tab).
    const list = existing || [];
    const usedIds = new Set(list.map((b) => b && b.id));
    let id = 'b' + boxSeq++;
    while (usedIds.has(id)) id = 'b' + boxSeq++;
    const prev = list.length ? list[list.length - 1] : null;
    const base = {
      id,
      text: '',
      x: 0.5,
      y: pickSpawnY(list),
      w: DEFAULT_WIDTH,
      size: prev && prev.size != null ? prev.size : DEFAULT_SIZE,
      font: prev && prev.font ? prev.font : MEME_FONTS[0].id,
      ink: prev && prev.ink ? prev.ink : MEME_INKS[0].id,
      align: prev && prev.align ? normalizeAlign(prev.align) : 'center',
      caps: prev && prev.caps !== undefined ? prev.caps : true,
    };
    return clampBox(Object.assign(base, overrides || {}));
  }

  function snapBoxPosition(rawX, rawY, { stageWidth = 0, stageHeight = 0, thresholdPx = SNAP_THRESHOLD_PX, disabled = false } = {}) {
    let x = clamp(rawX, MIN_BOX_X, MAX_BOX_X);
    let y = clamp(rawY, MIN_BOX_Y, MAX_BOX_Y);
    let guideX = null;
    let guideY = null;
    if (disabled) return { x, y, guideX, guideY };

    const tolX = stageWidth > 0 ? clamp(thresholdPx / stageWidth, 0.012, 0.045) : 0.025;
    const tolY = stageHeight > 0 ? clamp(thresholdPx / stageHeight, 0.012, 0.045) : 0.025;

    let bestDx = tolX;
    for (const gx of SNAP_GUIDES_X) {
      const d = Math.abs(x - gx);
      if (d <= bestDx) {
        bestDx = d;
        guideX = gx;
      }
    }
    if (guideX !== null) x = guideX;

    let bestDy = tolY;
    for (const gy of SNAP_GUIDES_Y) {
      const d = Math.abs(y - gy);
      if (d <= bestDy) {
        bestDy = d;
        guideY = gy;
      }
    }
    if (guideY !== null) y = guideY;

    return { x, y, guideX, guideY };
  }

  function hasCaptionText(boxes) {
    return Array.isArray(boxes) && boxes.some((b) => b && typeof b.text === 'string' && b.text.trim().length > 0);
  }

  // ---- Photo adjustments (brightness, contrast, saturation, warmth, vignette, sharpness + sepia/invert) ----

  function normalizeAdjust(adjust) {
    if (!adjust || typeof adjust !== 'object') return null;
    const out = {};
    for (const f of ADJUST_FIELDS) {
      const raw = adjust[f.key];
      if (raw == null || raw === '') continue;
      const num = Number(raw);
      if (!Number.isFinite(num)) continue;
      const val = Math.round(clamp(num, f.min, f.max));
      if (val !== f.def) out[f.key] = val;
    }
    const rawSepia = adjust.sepia === true
      ? 'classic'
      : (typeof adjust.sepia === 'string' && SEPIA_TONE_SET.has(adjust.sepia) ? adjust.sepia : null);
    if (rawSepia) {
      out.sepia = rawSepia;
      if (adjust.sepiaAmount != null && adjust.sepiaAmount !== '') {
        const amtNum = Number(adjust.sepiaAmount);
        if (Number.isFinite(amtNum)) {
          const amt = Math.round(clamp(amtNum, 0, 100));
          if (amt !== 100) out.sepiaAmount = amt;
        }
      }
    }
    if (adjust.invert === true) out.invert = true;
    return Object.keys(out).length ? out : null;
  }

  function hasAdjustEdits(adjust) {
    return normalizeAdjust(adjust) !== null;
  }

  // Applies brightness, contrast, warmth, sepia, saturation, invert, elliptical vignette,
  // and optional 3x3 unsharp-mask sharpness in-place on an RGBA pixel buffer.
  // Alpha is preserved and captions draw afterwards so text stays crisp.
  function applyAdjustFilter(rgba, width, height, adjust) {
    const norm = normalizeAdjust(adjust);
    if (!norm || !rgba || !rgba.length) return rgba;
    const bVal = (norm.brightness || 0) / 100;
    const cVal = (norm.contrast || 0) / 100;
    const sVal = (norm.saturation || 0) / 100;
    const wVal = (norm.warmth || 0) / 100;
    const vVal = (norm.vignette || 0) / 100;
    const sharpVal = (norm.sharpness || 0) / 100;
    const sepiaLut = norm.sepia ? (SEPIA_TONE_LUTS.get(norm.sepia) || SEPIA_TONE_LUTS.get('classic')) : null;
    const sepiaAmt = sepiaLut ? ((norm.sepiaAmount != null ? norm.sepiaAmount : 100) / 100) : 0;
    const doSepia = !!(sepiaLut && sepiaAmt > 0);
    const doInvert = norm.invert === true;

    const hasB = bVal !== 0;
    const bOffset = bVal * 55;
    const bGain = bVal >= 0 ? 1 + bVal * 0.25 : 1 + bVal * 0.45;
    const hasC = cVal !== 0;
    const cFactor = cVal >= 0 ? 1 + cVal * 0.9 : 1 + cVal * 0.65;
    const hasW = wVal !== 0;
    const hasS = sVal !== 0;
    const sat = 1 + sVal;
    const hasV = vVal > 0 && width > 0 && height > 0;
    const vStrength = vVal * 0.68;
    const invHalfW = hasV ? 2 / width : 0;
    const invHalfH = hasV ? 2 / height : 0;
    const hasPerPixel = hasB || hasC || hasW || doSepia || hasS || doInvert || hasV;

    if (hasPerPixel) {
      for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
        if (rgba[i + 3] === 0) continue;
        let r = rgba[i];
        let g = rgba[i + 1];
        let b = rgba[i + 2];

        if (hasB) {
          r = r * bGain + bOffset;
          g = g * bGain + bOffset;
          b = b * bGain + bOffset;
        }

        if (hasC) {
          r = 128 + (r - 128) * cFactor;
          g = 128 + (g - 128) * cFactor;
          b = 128 + (b - 128) * cFactor;
        }

        if (hasW) {
          const lumN = clamp((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255, 0, 1);
          const t = 2 * lumN - 1;
          const wScale = 1 - t * t * t * t;
          r += wVal * 28 * wScale;
          g += wVal * 6 * wScale;
          b -= wVal * 28 * wScale;
        }

        if (doSepia) {
          const lumIdx = Math.min(255, Math.max(0, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b))) * 3;
          const tr = sepiaLut[lumIdx];
          const tg = sepiaLut[lumIdx + 1];
          const tb = sepiaLut[lumIdx + 2];
          if (sepiaAmt >= 1) {
            r = tr;
            g = tg;
            b = tb;
          } else {
            r = r + (tr - r) * sepiaAmt;
            g = g + (tg - g) * sepiaAmt;
            b = b + (tb - b) * sepiaAmt;
          }
        }

        if (hasS) {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (sat <= 0) {
            r = lum;
            g = lum;
            b = lum;
          } else {
            r = lum + (r - lum) * sat;
            g = lum + (g - lum) * sat;
            b = lum + (b - lum) * sat;
          }
        }

        if (doInvert) {
          r = 255 - r;
          g = 255 - g;
          b = 255 - b;
        }

        if (hasV) {
          const px = p % width;
          const py = (p - px) / width;
          const dx = (px + 0.5) * invHalfW - 1;
          const dy = (py + 0.5) * invHalfH - 1;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist > 0.45) {
            const u = clamp((dist - 0.45) / 0.964, 0, 1);
            const falloff = u * u * (3 - 2 * u);
            const mul = 1 - falloff * vStrength;
            r *= mul;
            g *= mul;
            b *= mul;
          }
        }

        rgba[i] = r <= 0 ? 0 : r >= 255 ? 255 : Math.round(r);
        rgba[i + 1] = g <= 0 ? 0 : g >= 255 ? 255 : Math.round(g);
        rgba[i + 2] = b <= 0 ? 0 : b >= 255 ? 255 : Math.round(b);
      }
    }

    // 3x3 Gaussian-weighted unsharp mask (skips fully transparent pixels and avoids
    // bleeding transparent-neighbor RGB into opaque PNG edges).
    if (sharpVal > 0 && width >= 3 && height >= 3) {
      const src = new Uint8ClampedArray(rgba);
      const amount = sharpVal * 1.8;
      const stride = width * 4;
      for (let y = 0; y < height; y++) {
        const y0 = y > 0 ? (y - 1) * stride : 0;
        const y1 = y * stride;
        const y2 = y + 1 < height ? (y + 1) * stride : y1;
        for (let x = 0; x < width; x++) {
          const cIdx = y1 + x * 4;
          if (src[cIdx + 3] === 0) continue;
          const x0 = x > 0 ? (x - 1) * 4 : 0;
          const x1 = x * 4;
          const x2 = x + 1 < width ? (x + 1) * 4 : x1;

          const cr = src[cIdx];
          const cg = src[cIdx + 1];
          const cb = src[cIdx + 2];

          const i00 = y0 + x0; const i01 = y0 + x1; const i02 = y0 + x2;
          const i10 = y1 + x0;                      const i12 = y1 + x2;
          const i20 = y2 + x0; const i21 = y2 + x1; const i22 = y2 + x2;

          const r00 = src[i00 + 3] ? src[i00] : cr;
          const r01 = src[i01 + 3] ? src[i01] : cr;
          const r02 = src[i02 + 3] ? src[i02] : cr;
          const r10 = src[i10 + 3] ? src[i10] : cr;
          const r12 = src[i12 + 3] ? src[i12] : cr;
          const r20 = src[i20 + 3] ? src[i20] : cr;
          const r21 = src[i21 + 3] ? src[i21] : cr;
          const r22 = src[i22 + 3] ? src[i22] : cr;
          const blurR = (r00 + (r01 << 1) + r02 + (r10 << 1) + (cr << 2) + (r12 << 1) + r20 + (r21 << 1) + r22) * 0.0625;

          const g00 = src[i00 + 3] ? src[i00 + 1] : cg;
          const g01 = src[i01 + 3] ? src[i01 + 1] : cg;
          const g02 = src[i02 + 3] ? src[i02 + 1] : cg;
          const g10 = src[i10 + 3] ? src[i10 + 1] : cg;
          const g12 = src[i12 + 3] ? src[i12 + 1] : cg;
          const g20 = src[i20 + 3] ? src[i20 + 1] : cg;
          const g21 = src[i21 + 3] ? src[i21 + 1] : cg;
          const g22 = src[i22 + 3] ? src[i22 + 1] : cg;
          const blurG = (g00 + (g01 << 1) + g02 + (g10 << 1) + (cg << 2) + (g12 << 1) + g20 + (g21 << 1) + g22) * 0.0625;

          const b00 = src[i00 + 3] ? src[i00 + 2] : cb;
          const b01 = src[i01 + 3] ? src[i01 + 2] : cb;
          const b02 = src[i02 + 3] ? src[i02 + 2] : cb;
          const b10 = src[i10 + 3] ? src[i10 + 2] : cb;
          const b12 = src[i12 + 3] ? src[i12 + 2] : cb;
          const b20 = src[i20 + 3] ? src[i20 + 2] : cb;
          const b21 = src[i21 + 3] ? src[i21 + 2] : cb;
          const b22 = src[i22 + 3] ? src[i22 + 2] : cb;
          const blurB = (b00 + (b01 << 1) + b02 + (b10 << 1) + (cb << 2) + (b12 << 1) + b20 + (b21 << 1) + b22) * 0.0625;

          const nr = cr + (cr - blurR) * amount;
          const ng = cg + (cg - blurG) * amount;
          const nb = cb + (cb - blurB) * amount;

          rgba[cIdx] = nr <= 0 ? 0 : nr >= 255 ? 255 : Math.round(nr);
          rgba[cIdx + 1] = ng <= 0 ? 0 : ng >= 255 ? 255 : Math.round(ng);
          rgba[cIdx + 2] = nb <= 0 ? 0 : nb >= 255 ? 255 : Math.round(nb);
        }
      }
    }

    return rgba;
  }

  function applyAdjustFilterToCanvas(ctx, width, height, adjust) {
    const norm = normalizeAdjust(adjust);
    if (!norm || !ctx || !(width > 0 && height > 0)) return;
    const img = ctx.getImageData(0, 0, width, height);
    applyAdjustFilter(img.data, width, height, norm);
    ctx.putImageData(img, 0, 0);
  }

  function hasMemeEdits(state) {
    if (!state || typeof state !== 'object') return false;
    return hasCaptionText(state.boxes)
      || hasCrop(state.crop)
      || normalizeRotate(state.rotate) !== 0
      || hasAdjustEdits(state.adjust)
      || hasOutputEdits(state.output);
  }

  function serializeMemeState(boxes, { rotate = 0, crop = null, adjust = null, output = null } = {}) {
    return {
      version: 1,
      rotate: normalizeRotate(rotate),
      crop: normalizeCrop(crop),
      adjust: normalizeAdjust(adjust),
      output: normalizeOutput(output),
      boxes: (boxes || []).slice(0, MAX_BOXES).map(clampBox),
    };
  }

  function stripBoxIds(boxes) {
    return (boxes || []).slice(0, MAX_BOXES).map((b) => {
      const c = clampBox(b);
      return {
        text: c.text,
        x: c.x,
        y: c.y,
        w: c.w,
        size: c.size,
        font: c.font,
        ink: c.ink,
        align: c.align,
        caps: c.caps,
      };
    });
  }

  function hasUnsavedChanges(current, baseline) {
    const a = serializeMemeState(current && current.boxes, current || {});
    const b = serializeMemeState(baseline && baseline.boxes, baseline || {});
    if (a.rotate !== b.rotate) return true;
    if (JSON.stringify(a.crop) !== JSON.stringify(b.crop)) return true;
    if (JSON.stringify(a.adjust) !== JSON.stringify(b.adjust)) return true;
    if (JSON.stringify(a.output) !== JSON.stringify(b.output)) return true;
    return JSON.stringify(stripBoxIds(a.boxes)) !== JSON.stringify(stripBoxIds(b.boxes));
  }

  function deserializeBoxes(meme) {
    if (!meme || !Array.isArray(meme.boxes) || !meme.boxes.length) return [createBox([])];
    return meme.boxes.slice(0, MAX_BOXES).map(clampBox);
  }

  function deserializeState(meme) {
    if (!meme || typeof meme !== 'object') {
      return { version: 1, rotate: 0, crop: null, adjust: null, output: null, boxes: [] };
    }
    return {
      version: 1,
      rotate: normalizeRotate(meme.rotate),
      crop: normalizeCrop(meme.crop),
      adjust: normalizeAdjust(meme.adjust),
      output: normalizeOutput(meme.output),
      boxes: Array.isArray(meme.boxes) ? meme.boxes.slice(0, MAX_BOXES).map(clampBox) : [],
    };
  }

  // Word-wraps text to maxPx using ctx.measureText, preserving explicit newlines and
  // gracefully breaking extra-long unbroken tokens (URLs, CJK, long hashtags).
  function wrapLines(ctx, text, maxPx) {
    const raw = String(text || '');
    const paragraphs = raw.split(/\r?\n/);
    const measure = (s) => {
      if (ctx && typeof ctx.measureText === 'function') return ctx.measureText(s).width;
      return s.length * 10;
    };
    const out = [];
    for (const para of paragraphs) {
      if (!para.trim()) {
        out.push('');
        continue;
      }
      const words = para.split(/\s+/).filter(Boolean);
      let line = '';
      for (const word of words) {
        const candidate = line ? line + ' ' + word : word;
        if (measure(candidate) <= maxPx) {
          line = candidate;
        } else {
          if (line) out.push(line);
          if (measure(word) <= maxPx) {
            line = word;
          } else {
            let chunk = '';
            for (const ch of Array.from(word)) {
              if (chunk && measure(chunk + ch) > maxPx) {
                out.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            line = chunk;
          }
        }
      }
      if (line) out.push(line);
    }
    return out.length ? out : [''];
  }

  function cssFont(fontSpec, fontPx) {
    return `${fontSpec.weight} ${Math.round(fontPx * 10) / 10}px "${fontSpec.family}", Impact, sans-serif`;
  }

  // Computes exact pixel geometry and normalized (0..1) hit rect for one text box on an
  // image of size imgW x imgH. Both the live stage (via transform) and export canvas call this.
  function measureBoxLayout(ctx, box, imgW, imgH, { placeholder = '', showWrapBounds = false } = {}) {
    const b = clampBox(box);
    const fontSpec = fontFor(b.font);
    const inkSpec = inkFor(b.ink);
    const baseDim = Math.max(1, Math.min(imgW, imgH));
    const fontPx = Math.max(11, b.size * baseDim);
    const lineHeight = fontPx * 1.14;
    const strokePx = Math.max(2, fontPx * 0.14);
    const raw = String(b.text || '');
    const isPlaceholder = !raw.trim();
    const display = isPlaceholder ? String(placeholder || '') : raw;
    const finalText = b.caps ? display.toUpperCase() : display;

    if (ctx) ctx.font = cssFont(fontSpec, fontPx);
    const maxPx = Math.max(fontPx * 1.5, b.w * imgW);
    const lines = wrapLines(ctx, finalText, maxPx);
    const widthOf = (s) => (ctx && typeof ctx.measureText === 'function' ? ctx.measureText(s).width : s.length * fontPx * 0.55);
    let maxLineW = 0;
    for (const l of lines) maxLineW = Math.max(maxLineW, widthOf(l));

    // Centered boxes at the default width hug their text tightly so short labels drag freely
    // anywhere on the photo. Narrowed boxes, left/right-aligned boxes, and boxes actively being
    // width-resized hold their explicit column width so justification and wrap edges stay steady.
    const useExplicitW = !!(showWrapBounds || b.align !== 'center' || b.w < DEFAULT_WIDTH - 0.005);
    const contentW = useExplicitW
      ? Math.max(fontPx * 2.2, maxPx)
      : Math.max(fontPx * 2.2, Math.min(maxPx, maxLineW + strokePx * 1.5));
    const totalH = Math.max(lineHeight, lines.length * lineHeight);
    const padX = Math.max(8, fontPx * 0.25);
    const padY = Math.max(6, fontPx * 0.18);
    const boxW = Math.min(imgW * 0.98, contentW + padX * 2);
    const boxH = Math.min(imgH * 0.98, totalH + padY * 2);

    // Built-in vertical box padding plus the extra half-leading from lineHeight otherwise
    // forces a gap above the bottom edge. Allow just that slack to overhang the bottom
    // edge so captions can sit flush against the frame without clipping the letters.
    const bottomOverhang = Math.min(padY + (lineHeight - fontPx) / 2, boxH * 0.25);
    const minCy = boxH / 2;
    const maxCy = Math.max(minCy, imgH - boxH / 2 + bottomOverhang);

    const cx = clamp(b.x * imgW, boxW / 2, Math.max(boxW / 2, imgW - boxW / 2));
    const cy = clamp(b.y * imgH, minCy, maxCy);
    const innerHalf = Math.max(0, boxW / 2 - padX);
    const textX = b.align === 'left'
      ? cx - innerHalf + strokePx * 0.5
      : b.align === 'right'
        ? cx + innerHalf - strokePx * 0.5
        : cx;

    return {
      box: b,
      fontSpec,
      inkSpec,
      align: b.align,
      fontPx,
      lineHeight,
      strokePx,
      lines,
      isPlaceholder,
      cx,
      cy,
      textX,
      rect: {
        id: b.id,
        left: clamp((cx - boxW / 2) / imgW, 0, 1),
        top: clamp((cy - boxH / 2) / imgH, 0, 1),
        width: clamp(boxW / imgW, 0, 1),
        height: clamp(boxH / imgH, 0, 1),
        padNorm: (padX * 2) / imgW,
      },
    };
  }

  // Draws the base image (unless already painted with skipClear) and every text box.
  // Returns measured normalized hit rects.
  function drawMeme(ctx, sourceImg, imgW, imgH, boxes, { showPlaceholders = false, placeholderText = '', skipClear = false, wrapBoundsId = null } = {}) {
    if (!ctx || !(imgW > 0 && imgH > 0)) return [];
    if (!skipClear) ctx.clearRect(0, 0, imgW, imgH);
    if (sourceImg) ctx.drawImage(sourceImg, 0, 0, imgW, imgH);

    const rects = [];
    for (const rawBox of boxes || []) {
      const layout = measureBoxLayout(ctx, rawBox, imgW, imgH, {
        placeholder: placeholderText,
        showWrapBounds: !!(wrapBoundsId && rawBox && rawBox.id === wrapBoundsId),
      });
      if (showPlaceholders) rects.push(layout.rect);
      if (layout.isPlaceholder && !showPlaceholders) continue;

      ctx.save();
      ctx.font = cssFont(layout.fontSpec, layout.fontPx);
      ctx.textAlign = layout.align;
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = layout.strokePx;
      ctx.strokeStyle = layout.inkSpec.stroke;
      ctx.fillStyle = layout.inkSpec.fill;
      if (layout.isPlaceholder) ctx.globalAlpha = 0.5;

      const startY = layout.cy - ((layout.lines.length - 1) * layout.lineHeight) / 2;
      for (let i = 0; i < layout.lines.length; i++) {
        const line = layout.lines[i];
        if (!line) continue;
        const y = startY + i * layout.lineHeight;
        ctx.strokeText(line, layout.textX, y);
        ctx.fillText(line, layout.textX, y);
      }
      ctx.restore();
    }

    return rects;
  }

  function makeSurface(w, h, preferOffscreen) {
    if (preferOffscreen && typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  function drawRotatedImage(sourceImg, rotate, { preferOffscreen = false } = {}) {
    const r = normalizeRotate(rotate);
    const origW = sourceImg.width;
    const origH = sourceImg.height;
    const { width: rw, height: rh } = rotatedDimensions(origW, origH, r);
    const surf = makeSurface(rw, rh, preferOffscreen);
    const ctx = surf.getContext('2d', { colorSpace: 'display-p3' }) || surf.getContext('2d');
    ctx.save();
    if (r === 90) {
      ctx.translate(rw, 0);
      ctx.rotate(Math.PI / 2);
    } else if (r === 180) {
      ctx.translate(rw, rh);
      ctx.rotate(Math.PI);
    } else if (r === 270) {
      ctx.translate(0, rh);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.drawImage(sourceImg, 0, 0, origW, origH);
    ctx.restore();
    return surf;
  }

  async function ensureFontsLoaded(boxes) {
    if (typeof document === 'undefined' || !document.fonts || typeof document.fonts.load !== 'function') return;
    const loads = [];
    const seen = new Set();
    for (const b of boxes || []) {
      const f = fontFor(b && b.font);
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      loads.push(document.fonts.load(`${f.weight} 32px "${f.family}"`));
    }
    await Promise.allSettled(loads);
  }

  function hasAlphaPixels(ctx, w, h) {
    try {
      const data = ctx.getImageData(0, 0, w, h).data;
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
    } catch (_) {}
    return false;
  }

  function parseHexRgb(hex) {
    const s = String(hex || '').replace(/^#/, '');
    if (s.length !== 6) return null;
    const n = parseInt(s, 16);
    if (!Number.isFinite(n)) return null;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function drawRotatedInto(ctx, sourceImg, rw, rh, rotate) {
    const r = normalizeRotate(rotate);
    const origW = sourceImg.width;
    const origH = sourceImg.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, rw, rh);
    ctx.save();
    if (r === 90) {
      ctx.translate(rw, 0);
      ctx.rotate(Math.PI / 2);
    } else if (r === 180) {
      ctx.translate(rw, rh);
      ctx.rotate(Math.PI);
    } else if (r === 270) {
      ctx.translate(0, rh);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.drawImage(sourceImg, 0, 0, origW, origH);
    ctx.restore();
  }

  // ---- Pure-JS GIF89a Decoder & Encoder (zero dependencies, works in Chrome, Firefox & Node) ----

  function isGifBytes(input) {
    const b = input instanceof Uint8Array
      ? input
      : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
    if (!b || b.length < 6) return false;
    // "GIF87a" or "GIF89a"
    return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38
      && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61;
  }

  function decodeGifLzw(minCodeSize, data, pixelCount) {
    const out = new Uint8Array(pixelCount);
    if (pixelCount === 0) return out;
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let codeMask = (1 << codeSize) - 1;
    let nextCode = eoiCode + 1;

    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4096);
    for (let i = 0; i < clearCode; i++) suffix[i] = i;

    let bitBuf = 0;
    let bitCount = 0;
    let bytePos = 0;
    let outPos = 0;
    let prevCode = -1;
    let firstChar = 0;

    while (outPos < pixelCount) {
      while (bitCount < codeSize) {
        if (bytePos >= data.length) return out;
        bitBuf |= data[bytePos++] << bitCount;
        bitCount += 8;
      }
      const code = bitBuf & codeMask;
      bitBuf >>= codeSize;
      bitCount -= codeSize;

      if (code === clearCode) {
        codeSize = minCodeSize + 1;
        codeMask = (1 << codeSize) - 1;
        nextCode = eoiCode + 1;
        prevCode = -1;
        continue;
      }
      if (code === eoiCode) break;

      if (prevCode === -1) {
        if (code >= clearCode) break;
        out[outPos++] = code;
        prevCode = code;
        firstChar = code;
        continue;
      }

      let cur = code;
      let sp = 0;
      if (cur === nextCode) {
        stack[sp++] = firstChar;
        cur = prevCode;
      } else if (cur > nextCode) {
        break;
      }

      while (cur >= clearCode && sp < 4096) {
        stack[sp++] = suffix[cur];
        cur = prefix[cur];
      }
      if (cur >= clearCode) break;
      firstChar = cur;
      stack[sp++] = firstChar;

      while (sp > 0 && outPos < pixelCount) {
        out[outPos++] = stack[--sp];
      }

      if (nextCode < 4096) {
        prefix[nextCode] = prevCode;
        suffix[nextCode] = firstChar;
        nextCode++;
        if (nextCode === (1 << codeSize) && codeSize < 12) {
          codeSize++;
          codeMask = (1 << codeSize) - 1;
        }
      }
      prevCode = code;
    }
    return out;
  }

  function decodeGif(input) {
    const bytes = input instanceof Uint8Array
      ? input
      : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
    if (!bytes || !isGifBytes(bytes)) throw new Error(t('Could not decode the image.'));
    if (bytes.length > MAX_GIF_BYTES) throw new Error(t('Could not decode the image.'));
    if (bytes.length < 13) throw new Error(t('Could not decode the image.'));

    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    if (!(width > 0 && height > 0) || width * height > 16_000_000) {
      throw new Error(t('Could not decode the image.'));
    }

    const packed = bytes[10];
    const hasGct = !!(packed & 0x80);
    const gctCount = hasGct ? (1 << ((packed & 0x07) + 1)) : 0;
    let pos = 13;
    let gct = null;
    if (hasGct) {
      const end = pos + gctCount * 3;
      if (end > bytes.length) throw new Error(t('Could not decode the image.'));
      gct = bytes.subarray(pos, end);
      pos = end;
    }

    const canvas = new Uint8ClampedArray(width * height * 4);
    const rawFrames = [];
    let loopCount = 0;
    let gce = { disposal: 0, transIndex: -1, delayMs: 100 };

    const readSubBlocks = () => {
      const chunks = [];
      let total = 0;
      while (pos < bytes.length) {
        const len = bytes[pos++];
        if (len === 0) break;
        const end = Math.min(bytes.length, pos + len);
        chunks.push(bytes.subarray(pos, end));
        total += end - pos;
        pos = end;
      }
      const joined = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) {
        joined.set(ch, off);
        off += ch.length;
      }
      return { chunks, joined };
    };

    const INTERLACE_STARTS = [0, 4, 2, 1];
    const INTERLACE_STEPS = [8, 8, 4, 2];

    while (pos < bytes.length) {
      const intro = bytes[pos++];
      if (intro === 0x3b) break; // Trailer

      if (intro === 0x21) { // Extension
        if (pos >= bytes.length) break;
        const label = bytes[pos++];
        if (label === 0xf9) { // Graphic Control Extension
          const { joined } = readSubBlocks();
          if (joined.length >= 4) {
            const gPacked = joined[0];
            const disposal = (gPacked >> 2) & 0x07;
            const hasTrans = !!(gPacked & 0x01);
            const delayCs = joined[1] | (joined[2] << 8);
            const delayMs = (delayCs < 2 ? 10 : delayCs) * 10;
            gce = { disposal, transIndex: hasTrans ? joined[3] : -1, delayMs };
          }
        } else if (label === 0xff) { // Application Extension
          const { chunks } = readSubBlocks();
          if (chunks.length >= 2 && chunks[0].length === 11) {
            let ident = '';
            for (let i = 0; i < 11; i++) ident += String.fromCharCode(chunks[0][i]);
            if ((ident === 'NETSCAPE2.0' || ident === 'ANIMEXTS1.0') && chunks[1].length >= 3 && chunks[1][0] === 1) {
              loopCount = chunks[1][1] | (chunks[1][2] << 8);
            }
          }
        } else {
          readSubBlocks();
        }
        continue;
      }

      if (intro === 0x2c) { // Image Descriptor
        if (pos + 9 > bytes.length) break;
        const left = bytes[pos] | (bytes[pos + 1] << 8);
        const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
        const fw = bytes[pos + 4] | (bytes[pos + 5] << 8);
        const fh = bytes[pos + 6] | (bytes[pos + 7] << 8);
        const ipacked = bytes[pos + 8];
        pos += 9;

        const hasLct = !!(ipacked & 0x80);
        const interlaced = !!(ipacked & 0x40);
        const lctCount = hasLct ? (1 << ((ipacked & 0x07) + 1)) : 0;
        let ct = gct;
        if (hasLct) {
          const end = pos + lctCount * 3;
          if (end > bytes.length) break;
          ct = bytes.subarray(pos, end);
          pos = end;
        }
        if (pos >= bytes.length) break;
        const minCodeSize = bytes[pos++];
        if (minCodeSize < 2 || minCodeSize > 11) throw new Error(t('Could not decode the image.'));

        const { joined } = readSubBlocks();
        const pixelCount = fw * fh;
        const indices = decodeGifLzw(minCodeSize, joined, pixelCount);

        const prevCanvas = gce.disposal === 3 ? canvas.slice() : null;

        if (ct && fw > 0 && fh > 0) {
          const writeRow = (srcRow, dstRow) => {
            if (dstRow < 0 || dstRow >= height) return;
            const srcBase = srcRow * fw;
            const dstBase = dstRow * width;
            for (let x = 0; x < fw; x++) {
              const dx = left + x;
              if (dx < 0 || dx >= width) continue;
              const ci = indices[srcBase + x];
              if (ci === gce.transIndex) continue;
              const co = ci * 3;
              if (co + 2 >= ct.length) continue;
              const p = (dstBase + dx) * 4;
              canvas[p] = ct[co];
              canvas[p + 1] = ct[co + 1];
              canvas[p + 2] = ct[co + 2];
              canvas[p + 3] = 255;
            }
          };

          if (interlaced) {
            let srcRow = 0;
            for (let pass = 0; pass < 4; pass++) {
              for (let y = INTERLACE_STARTS[pass]; y < fh && srcRow < fh; y += INTERLACE_STEPS[pass]) {
                writeRow(srcRow++, top + y);
              }
            }
          } else {
            for (let y = 0; y < fh; y++) {
              writeRow(y, top + y);
            }
          }
        }

        rawFrames.push({ rgba: canvas.slice(), delayMs: gce.delayMs });

        if (gce.disposal === 2) {
          const x0 = Math.max(0, left);
          const y0 = Math.max(0, top);
          const x1 = Math.min(width, left + fw);
          const y1 = Math.min(height, top + fh);
          for (let y = y0; y < y1; y++) {
            const start = (y * width + x0) * 4;
            canvas.fill(0, start, start + (x1 - x0) * 4);
          }
        } else if (gce.disposal === 3 && prevCanvas) {
          canvas.set(prevCanvas);
        }

        gce = { disposal: 0, transIndex: -1, delayMs: 100 };
        continue;
      }

      // Unexpected padding/stray byte
      break;
    }

    if (!rawFrames.length) throw new Error(t('Could not decode the image.'));

    // Cap frame count at MAX_GIF_FRAMES by evenly downsampling and rolling dropped frames'
    // delays into the preceding kept frame so total playback duration stays intact.
    let frames = rawFrames;
    if (rawFrames.length > MAX_GIF_FRAMES) {
      frames = [];
      for (let k = 0; k < MAX_GIF_FRAMES; k++) {
        const start = Math.floor((k * rawFrames.length) / MAX_GIF_FRAMES);
        const end = k + 1 < MAX_GIF_FRAMES
          ? Math.floor(((k + 1) * rawFrames.length) / MAX_GIF_FRAMES)
          : rawFrames.length;
        let delayMs = 0;
        for (let j = start; j < end; j++) delayMs += rawFrames[j].delayMs;
        frames.push({ rgba: rawFrames[start].rgba, delayMs: Math.min(655350, Math.max(20, delayMs)) });
      }
    }

    return { width, height, loopCount, frames };
  }

  function buildGifPalette(frames, seedColors, maxColors = 256) {
    const maxOpaque = clamp((Math.round(Number(maxColors) || 256)) - 1, 15, 255);
    const palette = new Uint8Array(256 * 3);
    let palCount = 0;
    const seenSeed = new Set();
    const seedBins = new Set();
    for (const c of seedColors || []) {
      if (!c || c.length < 3 || palCount >= Math.min(254, maxOpaque - 1)) continue;
      const r = clamp(Math.round(c[0]), 0, 255);
      const g = clamp(Math.round(c[1]), 0, 255);
      const b = clamp(Math.round(c[2]), 0, 255);
      const k = (r << 16) | (g << 8) | b;
      if (seenSeed.has(k)) continue;
      seenSeed.add(k);
      seedBins.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
      palette[palCount * 3] = r;
      palette[palCount * 3 + 1] = g;
      palette[palCount * 3 + 2] = b;
      palCount++;
    }
    const seedCount = palCount;

    // Build RGB555 histogram sampled across frames (max 255 opaque colors; index 255 is reserved for transparency).
    const hist = new Uint32Array(32768);
    const frameCount = frames.length;
    const sampleFrames = [];
    if (frameCount <= 24) {
      for (let i = 0; i < frameCount; i++) sampleFrames.push(i);
    } else {
      for (let k = 0; k < 24; k++) sampleFrames.push(Math.floor((k * (frameCount - 1)) / 23));
    }
    const pxPerFrame = frames[0].rgba.length >> 2;
    const totalSamplePx = sampleFrames.length * pxPerFrame;
    const pxStride = Math.max(1, Math.floor(totalSamplePx / 280000));

    for (const fi of sampleFrames) {
      const rgba = frames[fi].rgba;
      for (let p = 0; p < pxPerFrame; p += pxStride) {
        const off = p << 2;
        if (rgba[off + 3] < 128) continue;
        const bin = ((rgba[off] >> 3) << 10) | ((rgba[off + 1] >> 3) << 5) | (rgba[off + 2] >> 3);
        hist[bin]++;
      }
    }

    let binCount = 0;
    for (let i = 0; i < 32768; i++) if (hist[i] > 0 && !seedBins.has(i)) binCount++;
    const bins = new Int32Array(binCount);
    let bi = 0;
    for (let i = 0; i < 32768; i++) if (hist[i] > 0 && !seedBins.has(i)) bins[bi++] = i;

    const budget = Math.max(1, maxOpaque - palCount);
    if (binCount === 0) {
      if (palCount === 0) palCount = 1;
      return { palette, count: palCount, seedCount };
    }

    if (binCount <= budget) {
      for (let i = 0; i < binCount && palCount < maxOpaque; i++) {
        const b = bins[i];
        const r5 = (b >> 10) & 31;
        const g5 = (b >> 5) & 31;
        const b5 = b & 31;
        palette[palCount * 3] = (r5 << 3) | (r5 >> 2);
        palette[palCount * 3 + 1] = (g5 << 3) | (g5 >> 2);
        palette[palCount * 3 + 2] = (b5 << 3) | (b5 >> 2);
        palCount++;
      }
      return { palette, count: palCount, seedCount };
    }

    const makeBox = (start, end) => {
      let rMin = 31; let rMax = 0;
      let gMin = 31; let gMax = 0;
      let bMin = 31; let bMax = 0;
      let count = 0;
      for (let i = start; i < end; i++) {
        const v = bins[i];
        const r = (v >> 10) & 31;
        const g = (v >> 5) & 31;
        const b = v & 31;
        if (r < rMin) rMin = r;
        if (r > rMax) rMax = r;
        if (g < gMin) gMin = g;
        if (g > gMax) gMax = g;
        if (b < bMin) bMin = b;
        if (b > bMax) bMax = b;
        count += hist[v];
      }
      const rSpan = rMax - rMin;
      const gSpan = gMax - gMin;
      const bSpan = bMax - bMin;
      const maxSpan = Math.max(rSpan, gSpan, bSpan);
      const axis = gSpan >= rSpan && gSpan >= bSpan ? 1 : (rSpan >= bSpan ? 0 : 2);
      return { start, end, count, axis, maxSpan, score: maxSpan > 0 && end - start > 1 ? maxSpan * Math.sqrt(count) : 0 };
    };

    const boxes = [makeBox(0, binCount)];
    const bucketCounts = new Int32Array(32);
    const bucketStart = new Int32Array(32);
    const scratch = new Int32Array(binCount);

    while (boxes.length < budget) {
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].score > bestScore) {
          bestScore = boxes[i].score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;

      const box = boxes[bestIdx];
      const shift = box.axis === 0 ? 10 : (box.axis === 1 ? 5 : 0);
      bucketCounts.fill(0);
      for (let i = box.start; i < box.end; i++) {
        bucketCounts[(bins[i] >> shift) & 31]++;
      }
      let acc = 0;
      for (let c = 0; c < 32; c++) {
        bucketStart[c] = acc;
        acc += bucketCounts[c];
      }
      for (let i = box.start; i < box.end; i++) {
        const v = bins[i];
        const c = (v >> shift) & 31;
        scratch[bucketStart[c]++] = v;
      }
      const len = box.end - box.start;
      for (let i = 0; i < len; i++) bins[box.start + i] = scratch[i];

      const half = box.count / 2;
      let sum = 0;
      let mid = box.start + 1;
      for (let i = box.start; i < box.end - 1; i++) {
        sum += hist[bins[i]];
        if (sum >= half) {
          mid = i + 1;
          break;
        }
      }
      if (mid <= box.start) mid = box.start + 1;
      if (mid >= box.end) mid = box.end - 1;

      boxes[bestIdx] = makeBox(box.start, mid);
      boxes.push(makeBox(mid, box.end));
    }

    for (const box of boxes) {
      if (palCount >= maxOpaque) break;
      let rSum = 0; let gSum = 0; let bSum = 0; let wSum = 0;
      for (let i = box.start; i < box.end; i++) {
        const v = bins[i];
        const w = hist[v];
        const r5 = (v >> 10) & 31;
        const g5 = (v >> 5) & 31;
        const b5 = v & 31;
        rSum += ((r5 << 3) | (r5 >> 2)) * w;
        gSum += ((g5 << 3) | (g5 >> 2)) * w;
        bSum += ((b5 << 3) | (b5 >> 2)) * w;
        wSum += w;
      }
      if (wSum > 0) {
        palette[palCount * 3] = Math.round(rSum / wSum);
        palette[palCount * 3 + 1] = Math.round(gSum / wSum);
        palette[palCount * 3 + 2] = Math.round(bSum / wSum);
        palCount++;
      }
    }

    return { palette, count: palCount, seedCount };
  }

  function encodeGifLzw(indices, out, minCodeSize = 8) {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    const HSIZE = 8192;
    const HMASK = HSIZE - 1;
    const htab = new Int32Array(HSIZE);
    const codetab = new Int16Array(HSIZE);
    htab.fill(-1);

    const block = new Uint8Array(256);
    let blockLen = 0;
    let bitBuf = 0;
    let bitCount = 0;

    const flushBlock = () => {
      if (blockLen === 0) return;
      out.push(blockLen);
      for (let i = 0; i < blockLen; i++) out.push(block[i]);
      blockLen = 0;
    };

    const emitCode = (code, size) => {
      bitBuf |= code << bitCount;
      bitCount += size;
      while (bitCount >= 8) {
        block[blockLen++] = bitBuf & 0xff;
        bitBuf >>= 8;
        bitCount -= 8;
        if (blockLen === 255) flushBlock();
      }
    };

    out.push(minCodeSize);
    let codeSize = minCodeSize + 1;
    let maxCode = 1 << codeSize;
    let nextCode = eoiCode + 1;

    emitCode(clearCode, codeSize);

    if (indices.length > 0) {
      let ent = indices[0];
      for (let i = 1; i < indices.length; i++) {
        const c = indices[i];
        const key = (ent << 8) | c;
        let slot = ((ent << 5) ^ (c << 3) ^ ent) & HMASK;
        let found = false;
        while (htab[slot] !== -1) {
          if (htab[slot] === key) {
            ent = codetab[slot];
            found = true;
            break;
          }
          slot = (slot + 1) & HMASK;
        }
        if (found) continue;

        emitCode(ent, codeSize);
        if (nextCode < 4096) {
          htab[slot] = key;
          codetab[slot] = nextCode;
          nextCode++;
          if (nextCode > maxCode && codeSize < 12) {
            codeSize++;
            maxCode = 1 << codeSize;
          }
        } else {
          emitCode(clearCode, codeSize);
          htab.fill(-1);
          codeSize = minCodeSize + 1;
          maxCode = 1 << codeSize;
          nextCode = eoiCode + 1;
        }
        ent = c;
      }
      emitCode(ent, codeSize);
    }

    emitCode(eoiCode, codeSize);
    if (bitCount > 0) {
      block[blockLen++] = bitBuf & 0xff;
      if (blockLen === 255) flushBlock();
    }
    flushBlock();
    out.push(0x00); // Block terminator
  }

  function encodeGif({ width, height, frames, loopCount = 0, seedColors = [], maxColors = 256 }) {
    if (!(width > 0 && height > 0) || !Array.isArray(frames) || !frames.length) {
      throw new Error(t('Could not render the meme image.'));
    }

    const TRANS_INDEX = 255;
    const pixelCount = width * height;

    let hasSourceAlpha = false;
    for (let fi = 0; fi < frames.length && !hasSourceAlpha; fi++) {
      const rgba = frames[fi].rgba;
      for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i] < 128) {
          hasSourceAlpha = true;
          break;
        }
      }
    }

    const { palette, count: palCount, seedCount } = buildGifPalette(frames, seedColors, maxColors);
    const lut = new Int16Array(32768);
    lut.fill(-1);
    for (let i = 0; i < seedCount; i++) {
      const key = ((palette[i * 3] >> 3) << 10) | ((palette[i * 3 + 1] >> 3) << 5) | (palette[i * 3 + 2] >> 3);
      if (lut[key] === -1) lut[key] = i;
    }

    const mapRgb = (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      let idx = lut[key];
      if (idx !== -1) return idx;
      const qr = ((r >> 3) << 3) | (r >> 6);
      const qg = ((g >> 3) << 3) | (g >> 6);
      const qb = ((b >> 3) << 3) | (b >> 6);
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < palCount; i++) {
        const dr = qr - palette[i * 3];
        const dg = qg - palette[i * 3 + 1];
        const db = qb - palette[i * 3 + 2];
        const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
          if (dist === 0) break;
        }
      }
      lut[key] = best;
      return best;
    };

    // Quantize frames and merge consecutive identical frames to trim size and speed up LZW.
    const qFrames = [];
    for (let fi = 0; fi < frames.length; fi++) {
      const rgba = frames[fi].rgba;
      const delayMs = Math.max(20, Number(frames[fi].delayMs) || 100);
      const indexed = new Uint8Array(pixelCount);
      for (let p = 0; p < pixelCount; p++) {
        const off = p << 2;
        indexed[p] = rgba[off + 3] < 128 ? TRANS_INDEX : mapRgb(rgba[off], rgba[off + 1], rgba[off + 2]);
      }
      if (qFrames.length > 0) {
        const prev = qFrames[qFrames.length - 1];
        let same = true;
        for (let p = 0; p < pixelCount; p++) {
          if (indexed[p] !== prev.indexed[p]) {
            same = false;
            break;
          }
        }
        if (same && prev.delayMs + delayMs <= 655350) {
          prev.delayMs += delayMs;
          continue;
        }
      }
      qFrames.push({ indexed, delayMs });
    }

    const out = [];
    const pushU16 = (v) => { out.push(v & 0xff, (v >> 8) & 0xff); };

    // Header "GIF89a"
    out.push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
    // Logical Screen Descriptor: 256-entry GCT (packed = 0xF7)
    pushU16(width);
    pushU16(height);
    out.push(0xf7, 0x00, 0x00);
    // Global Color Table (256 * 3 bytes)
    for (let i = 0; i < palette.length; i++) out.push(palette[i]);

    // NETSCAPE2.0 looping extension for animated GIFs
    if (qFrames.length > 1) {
      out.push(
        0x21, 0xff, 0x0b,
        0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
        0x03, 0x01, loopCount & 0xff, (loopCount >> 8) & 0xff,
        0x00
      );
    }

    let prevIndexed = null;
    for (let fi = 0; fi < qFrames.length; fi++) {
      const { indexed, delayMs } = qFrames[fi];
      const delayCs = clamp(Math.round(delayMs / 10), 2, 65535);

      let left = 0;
      let top = 0;
      let subW = width;
      let subH = height;
      let framePixels = indexed;
      let hasTrans = hasSourceAlpha;
      let disposal = hasSourceAlpha ? 2 : 1;

      if (!hasSourceAlpha && prevIndexed) {
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < height; y++) {
          const row = y * width;
          for (let x = 0; x < width; x++) {
            const p = row + x;
            if (indexed[p] !== prevIndexed[p]) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX >= minX && maxY >= minY) {
          left = minX;
          top = minY;
          subW = maxX - minX + 1;
          subH = maxY - minY + 1;
          framePixels = new Uint8Array(subW * subH);
          for (let y = 0; y < subH; y++) {
            const srcRow = (top + y) * width + left;
            const dstRow = y * subW;
            for (let x = 0; x < subW; x++) {
              const idx = indexed[srcRow + x];
              framePixels[dstRow + x] = idx === prevIndexed[srcRow + x] ? TRANS_INDEX : idx;
            }
          }
          hasTrans = true;
          disposal = 1;
        } else {
          left = 0;
          top = 0;
          subW = 1;
          subH = 1;
          framePixels = new Uint8Array([TRANS_INDEX]);
          hasTrans = true;
          disposal = 1;
        }
      }

      // Graphic Control Extension
      const gcePacked = (disposal << 2) | (hasTrans ? 1 : 0);
      out.push(0x21, 0xf9, 0x04, gcePacked);
      pushU16(delayCs);
      out.push(hasTrans ? TRANS_INDEX : 0x00, 0x00);

      // Image Descriptor
      out.push(0x2c);
      pushU16(left);
      pushU16(top);
      pushU16(subW);
      pushU16(subH);
      out.push(0x00);

      encodeGifLzw(framePixels, out, 8);
      prevIndexed = indexed;
    }

    // Trailer
    out.push(0x3b);
    return new Uint8Array(out);
  }

  async function tryDecodeGifBlob(blob, mimeHint) {
    if (!blob || typeof blob.arrayBuffer !== 'function') return null;
    const type = mimeHint || blob.type || '';
    if (type && type !== 'image/gif') return null;
    if (!type && typeof blob.slice === 'function') {
      const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
      if (!isGifBytes(head)) return null;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!isGifBytes(bytes)) return null;
    return decodeGif(bytes);
  }

  function collectCaptionSeedColors(boxes) {
    if (!hasCaptionText(boxes)) return [];
    const seeds = [[255, 255, 255], [0, 0, 0]];
    for (const b of boxes || []) {
      if (!b || !String(b.text || '').trim()) continue;
      const ink = inkFor(b.ink);
      const fill = parseHexRgb(ink.fill);
      const stroke = parseHexRgb(ink.stroke);
      if (fill) seeds.push(fill);
      if (stroke) seeds.push(stroke);
    }
    return seeds;
  }

  // Bakes rotation, crop, optional resize/compression, and meme text overlays onto a fresh
  // EXIF-free canvas capped at MAX_EXPORT_EDGE (or an animated GIF89a capped at
  // MAX_GIF_EXPORT_EDGE / MAX_GIF_FRAMES). Accepts either
  // (sourceBlob, boxes, { mimeHint, rotate, crop, output, decodedGif, decodedBitmap })
  // or (sourceBlob, state, { mimeHint, decodedGif, decodedBitmap }).
  async function renderMemeBlob(sourceBlob, boxesOrState, opts) {
    if (!sourceBlob) throw new Error(t('Could not read the image.'));
    const options = opts || {};
    const boxes = Array.isArray(boxesOrState) ? boxesOrState : (boxesOrState && boxesOrState.boxes) || [];
    const rotate = normalizeRotate(
      options.rotate != null ? options.rotate : (boxesOrState && !Array.isArray(boxesOrState) ? boxesOrState.rotate : 0)
    );
    const crop = normalizeCrop(
      options.crop !== undefined ? options.crop : (boxesOrState && !Array.isArray(boxesOrState) ? boxesOrState.crop : null)
    );
    const adjust = normalizeAdjust(
      options.adjust !== undefined ? options.adjust : (boxesOrState && !Array.isArray(boxesOrState) ? boxesOrState.adjust : null)
    );
    const rawOutput = options.output !== undefined
      ? options.output
      : (boxesOrState && !Array.isArray(boxesOrState) ? boxesOrState.output : null);
    const mimeHint = options.mimeHint || '';
    const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : null;

    if (hasCaptionText(boxes)) await ensureFontsLoaded(boxes);
    if (isCancelled && isCancelled()) return null;

    // Animated GIF path: decode once (or reuse modal's decodedGif), composite captions once
    // onto a transparent overlay, bake every frame, and re-encode as GIF89a.
    const decodedGif = options.decodedGif || await tryDecodeGifBlob(sourceBlob, mimeHint);
    if (isCancelled && isCancelled()) return null;
    if (decodedGif && decodedGif.frames.length > 1) {
      if (Math.min(decodedGif.width, decodedGif.height) < MIN_DIM) {
        throw new Error(t('This image is too small to edit (minimum 200 × 200 px).'));
      }
      const rotDims = rotatedDimensions(decodedGif.width, decodedGif.height, rotate);
      const cropRect = croppedPixelRect(rotDims.width, rotDims.height, crop);
      const check = validateDimensions(cropRect.sw, cropRect.sh);
      if (!check.ok) {
        throw new Error(t('Crop must stay within 3:1 and at least 200 × 200 px.'));
      }
      const gifOutput = normalizeOutput(rawOutput, { isGif: true });
      const out = resolveOutputDimensions(cropRect.sw, cropRect.sh, gifOutput, MAX_GIF_EXPORT_EDGE);
      const sourceFrames = (gifOutput && gifOutput.gifHalfFps)
        ? thinGifFrames(decodedGif.frames)
        : decodedGif.frames;

      const srcCanvas = makeSurface(decodedGif.width, decodedGif.height, true);
      const srcCtx = srcCanvas.getContext('2d');
      const rotCanvas = rotate !== 0 ? makeSurface(rotDims.width, rotDims.height, true) : null;
      const rotCtx = rotCanvas ? rotCanvas.getContext('2d') : null;
      const outCanvas = makeSurface(out.width, out.height, true);
      const outCtx = outCanvas.getContext('2d', { willReadFrequently: true }) || outCanvas.getContext('2d');

      let overlayCanvas = null;
      if (hasCaptionText(boxes)) {
        overlayCanvas = makeSurface(out.width, out.height, true);
        const overlayCtx = overlayCanvas.getContext('2d');
        drawMeme(overlayCtx, null, out.width, out.height, boxes, {
          showPlaceholders: false,
          skipClear: true,
        });
      }
      const renderedFrames = [];
      for (let i = 0; i < sourceFrames.length; i++) {
        const f = sourceFrames[i];
        srcCtx.putImageData(new ImageData(f.rgba, decodedGif.width, decodedGif.height), 0, 0);
        let frameSurf = srcCanvas;
        if (rotate !== 0 && rotCtx) {
          drawRotatedInto(rotCtx, srcCanvas, rotDims.width, rotDims.height, rotate);
          frameSurf = rotCanvas;
        }
        outCtx.clearRect(0, 0, out.width, out.height);
        outCtx.drawImage(frameSurf, cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh, 0, 0, out.width, out.height);
        if (adjust) applyAdjustFilterToCanvas(outCtx, out.width, out.height, adjust);
        if (overlayCanvas) outCtx.drawImage(overlayCanvas, 0, 0);
        renderedFrames.push({
          rgba: outCtx.getImageData(0, 0, out.width, out.height).data,
          delayMs: f.delayMs,
        });
        if ((i & 7) === 7) {
          await new Promise((r) => setTimeout(r, 0));
          if (isCancelled && isCancelled()) return null;
        }
      }

      if (isCancelled && isCancelled()) return null;
      const gifBytes = encodeGif({
        width: out.width,
        height: out.height,
        frames: renderedFrames,
        loopCount: decodedGif.loopCount,
        seedColors: collectCaptionSeedColors(boxes),
        maxColors: (gifOutput && gifOutput.gifColors) || 256,
      });
      return {
        blob: new Blob([gifBytes], { type: 'image/gif' }),
        mime: 'image/gif',
        dim: out.width + 'x' + out.height,
      };
    }

    let ownedBmp = null;
    try {
      let bmp = options.decodedBitmap || null;
      if (!bmp) {
        if (typeof createImageBitmap !== 'function') throw new Error(t('Could not decode the image.'));
        ownedBmp = await createImageBitmap(sourceBlob);
        bmp = ownedBmp;
      }
      if (!(bmp.width > 0 && bmp.height > 0)) throw new Error(t('Could not decode the image.'));
      if (Math.min(bmp.width, bmp.height) < MIN_DIM) {
        throw new Error(t('This image is too small to edit (minimum 200 × 200 px).'));
      }

      const rotated = rotate === 0 ? bmp : drawRotatedImage(bmp, rotate, { preferOffscreen: true });
      const cropRect = croppedPixelRect(rotated.width, rotated.height, crop);
      const check = validateDimensions(cropRect.sw, cropRect.sh);
      if (!check.ok) {
        throw new Error(t('Crop must stay within 3:1 and at least 200 × 200 px.'));
      }
      const staticOutput = normalizeOutput(rawOutput, { isGif: false });
      const out = resolveOutputDimensions(cropRect.sw, cropRect.sh, staticOutput, MAX_EXPORT_EDGE);
      const canvas = makeSurface(out.width, out.height, true);
      const ctx = canvas.getContext('2d', { colorSpace: 'display-p3', willReadFrequently: !!adjust }) || canvas.getContext('2d');
      ctx.drawImage(rotated, cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh, 0, 0, out.width, out.height);
      if (adjust) applyAdjustFilterToCanvas(ctx, out.width, out.height, adjust);

      const sourceType = mimeHint || sourceBlob.type || 'image/jpeg';
      const keepAlpha = sourceType !== 'image/jpeg' && hasAlphaPixels(ctx, out.width, out.height);
      const outType = resolveStaticFormat(sourceType, keepAlpha, staticOutput && staticOutput.format);
      if (outType === 'image/jpeg' && keepAlpha) {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.restore();
      }
      drawMeme(ctx, null, out.width, out.height, boxes, { showPlaceholders: false, skipClear: true });

      const quality = outType === 'image/png'
        ? undefined
        : (staticOutput && staticOutput.quality != null ? staticOutput.quality : DEFAULT_QUALITY);
      const blob = canvas.convertToBlob
        ? await canvas.convertToBlob(quality == null ? { type: outType } : { type: outType, quality })
        : await new Promise((res) => canvas.toBlob(res, outType, quality));
      if (!blob) throw new Error(t('Could not render the meme image.'));
      return {
        blob,
        mime: blob.type || outType,
        dim: out.width + 'x' + out.height,
      };
    } finally {
      if (ownedBmp && typeof ownedBmp.close === 'function') ownedBmp.close();
    }
  }

  function downloadFileName(name, mime, hasText = true) {
    const ext = mime === 'image/gif'
      ? '.gif'
      : mime === 'image/png'
        ? '.png'
        : mime === 'image/webp'
          ? '.webp'
          : '.jpg';
    const fallback = hasText ? 'meme' : 'image';
    const stem = String(name || fallback).replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '-') || fallback;
    const suffix = hasText ? '-meme' : '-edited';
    return stem.endsWith(suffix) ? stem + ext : stem + suffix + ext;
  }

  // ---- Interactive Memeify Modal ----
  //
  // Mounts its own fixed overlay (.meme-overlay) on document.body so it stacks cleanly over
  // both the side panel's composer modal and the full-size tab composer without disturbing
  // the underlying draft or caret.

  const activeClosers = new Set();

  const FOCUSABLE_SELECTOR =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function getFocusable(rootEl) {
    return [...rootEl.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => {
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest('[hidden]')) return false;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      return true;
    });
  }

  // Explicitly dispose any open Memeify overlay (including while Apply/Reset is busy),
  // releasing global listeners, timers, and bitmaps cleanly.
  function close() {
    for (const fn of [...activeClosers]) fn();
  }

  async function open(opts) {
    const core = window.SidecarCore;
    if (!core) throw new Error('SidecarCore is not loaded');
    const { h, icon } = core;
    const o = opts || {};
    const sourceBlob = o.sourceBlob || o.blob;
    const sourceMime = o.sourceMime || o.mime || '';
    const sourceName = o.sourceName || o.name || 'image';
    const {
      meme = null,
      onApply,
      onReset,
    } = o;

    if (!sourceBlob) throw new Error(t('Could not read the image.'));

    let decodedGif = null;
    try {
      decodedGif = await tryDecodeGifBlob(sourceBlob, sourceMime);
    } catch (_) {
      decodedGif = null;
    }
    const isAnimatedGif = !!(decodedGif && decodedGif.frames.length > 1);
    let imgBmp = null;
    let baseW = 0;
    let baseH = 0;

    if (isAnimatedGif) {
      baseW = decodedGif.width;
      baseH = decodedGif.height;
      if (Math.min(baseW, baseH) < MIN_DIM) {
        throw new Error(t('This image is too small to edit (minimum 200 × 200 px).'));
      }
    } else {
      if (typeof createImageBitmap !== 'function') throw new Error(t('Could not decode the image.'));
      imgBmp = await createImageBitmap(sourceBlob);
      if (!(imgBmp.width > 0 && imgBmp.height > 0)) {
        if (typeof imgBmp.close === 'function') imgBmp.close();
        throw new Error(t('Could not decode the image.'));
      }
      if (Math.min(imgBmp.width, imgBmp.height) < MIN_DIM) {
        if (typeof imgBmp.close === 'function') imgBmp.close();
        throw new Error(t('This image is too small to edit (minimum 200 × 200 px).'));
      }
      baseW = imgBmp.width;
      baseH = imgBmp.height;
    }

    const exportMaxEdge = isAnimatedGif ? MAX_GIF_EXPORT_EDGE : MAX_EXPORT_EDGE;

    return new Promise((resolve) => {
      const priorFocus = document.activeElement;
      const initial = deserializeState(meme);
      const hadExistingMeme = hasMemeEdits(initial);

      let rotate = initial.rotate;
      let crop = initial.crop;
      let adjust = initial.adjust;
      let output = normalizeOutput(initial.output, { isGif: isAnimatedGif });
      let boxes = initial.boxes;
      let activeId = boxes.length ? boxes[0].id : null;
      let activePreset = 'free';
      let autoCropNotice = false;

      let sourceHasAlpha = false;
      if (!isAnimatedGif && imgBmp && (sourceMime || sourceBlob.type) !== 'image/jpeg') {
        try {
          const probeW = Math.min(256, imgBmp.width);
          const probeH = Math.min(256, imgBmp.height);
          const probeCanvas = makeSurface(probeW, probeH, true);
          const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true }) || probeCanvas.getContext('2d');
          probeCtx.drawImage(imgBmp, 0, 0, probeW, probeH);
          sourceHasAlpha = hasAlphaPixels(probeCtx, probeW, probeH);
        } catch (_) {
          sourceHasAlpha = false;
        }
      }

      // Determine starting mode:
      // 1) If the uncropped image exceeds 3:1 / 1:3 and has no saved crop, pre-fit a centered
      //    valid crop and open straight into Crop & rotate with a clear notice.
      // 2) If reopening an existing crop/rotate-only edit (no text), open in Crop & rotate.
      // 3) If reopening an existing size/compression-only edit (no text/crop/rotate), open in Size.
      // 4) Otherwise open in Text mode with 1 default caption box ready for typing.
      const initRot = rotatedDimensions(baseW, baseH, rotate);
      let mode = 'text';
      if (!crop && !validateDimensions(initRot.width, initRot.height).ok) {
        crop = autoCropForRatio(initRot.width, initRot.height);
        mode = 'crop';
        autoCropNotice = true;
      } else if (!hasCaptionText(boxes) && (hasCrop(crop) || rotate !== 0)) {
        mode = 'crop';
      } else if (!hasCaptionText(boxes) && hasAdjustEdits(adjust)) {
        mode = 'adjust';
      } else if (!hasCaptionText(boxes) && hasOutputEdits(output, { isGif: isAnimatedGif })) {
        mode = 'size';
      } else if (!boxes.length) {
        boxes = [createBox([])];
        activeId = boxes[0].id;
      }
      // Snapshot the opened state so an accidental click outside the modal never
      // discards unapplied text, box placement/styling, crop, rotation, adjust, or size edits.
      const baselineState = serializeMemeState(boxes, { rotate, crop, adjust, output });
      let dismissGuardNotice = false;
      let dismissGuardTimer = null;
      let estimateTimer = null;
      let estimateSeq = 0;
      let lastEstimate = null;
      let lastEstimateKey = '';
      let sizeZoom = MIN_SIZE_ZOOM;
      let sizePanX = 0.5;
      let sizePanY = 0.5;
      let previewEncoded = null;
      let sizeFallbackCanvas = null;
      let sizeFallbackCtx = null;

      function clearPreviewEncoded() {
        if (previewEncoded && previewEncoded.bitmap && typeof previewEncoded.bitmap.close === 'function') {
          try { previewEncoded.bitmap.close(); } catch (_) {}
        }
        previewEncoded = null;
      }

      let rotatedCache = { deg: -1, surf: null };
      let gifFrameIdx = 0;
      let gifAnimTimer = null;
      let gifFrameCanvas = null;
      let gifFrameCtx = null;
      let gifRotCanvas = null;
      let gifRotCtx = null;
      let gifRenderedFrameIdx = -1;
      let gifRenderedRotDeg = -1;
      let gifRenderedRotIdx = -1;
      let stageCssW = 280;
      let stageCssH = 200;
      let rafPending = false;
      let busy = false;
      let closed = false;
      let dragJustEnded = false;
      let resizingWidthId = null;
      const latestRects = new Map();

      const placeholderLabel = t('Type meme text…');

      function getActive() {
        return boxes.find((b) => b.id === activeId) || null;
      }

      function getRotatedSurface() {
        if (isAnimatedGif) {
          if (!gifFrameCanvas) {
            gifFrameCanvas = makeSurface(baseW, baseH, false);
            gifFrameCtx = gifFrameCanvas.getContext('2d');
          }
          if (gifRenderedFrameIdx !== gifFrameIdx) {
            const f = decodedGif.frames[gifFrameIdx];
            gifFrameCtx.putImageData(new ImageData(f.rgba, baseW, baseH), 0, 0);
            gifRenderedFrameIdx = gifFrameIdx;
          }
          if (rotate === 0) return gifFrameCanvas;
          const rot = rotatedDimensions(baseW, baseH, rotate);
          if (!gifRotCanvas || gifRotCanvas.width !== rot.width || gifRotCanvas.height !== rot.height) {
            gifRotCanvas = makeSurface(rot.width, rot.height, false);
            gifRotCtx = gifRotCanvas.getContext('2d');
            gifRenderedRotDeg = -1;
          }
          if (gifRenderedRotDeg !== rotate || gifRenderedRotIdx !== gifFrameIdx) {
            drawRotatedInto(gifRotCtx, gifFrameCanvas, rot.width, rot.height, rotate);
            gifRenderedRotDeg = rotate;
            gifRenderedRotIdx = gifFrameIdx;
          }
          return gifRotCanvas;
        }
        if (rotatedCache.deg === rotate && rotatedCache.surf) return rotatedCache.surf;
        rotatedCache = { deg: rotate, surf: rotate === 0 ? imgBmp : drawRotatedImage(imgBmp, rotate) };
        return rotatedCache.surf;
      }

      function currentCropRect() {
        const rot = rotatedDimensions(baseW, baseH, rotate);
        return croppedPixelRect(rot.width, rot.height, crop);
      }

      function currentCropValidation() {
        const rect = currentCropRect();
        return validateDimensions(rect.sw, rect.sh);
      }

      function currentCropNorm() {
        return normalizeCrop(crop) || { x: 0, y: 0, w: 1, h: 1 };
      }

      // ---- DOM ----
      const backdrop = h('div', { className: 'modal-overlay meme-overlay is-open' });
      const card = h('div', {
        className: 'modal is-open meme-modal',
        'aria-modal': 'true',
        'aria-label': t('Memeify'),
      });
      card.setAttribute('role', 'dialog');
      card.tabIndex = -1;

      const closeBtn = h('button', { className: 'modal-x', type: 'button', title: t('Close'), 'aria-label': t('Close') }, [icon('x')]);
      const heading = h('h3', { className: 'meme-title', textContent: t('Memeify') });
      const head = h('div', { className: 'meme-head' }, [heading]);

      // Mode switch: Text | Crop & rotate | Adjust | Size
      const slidersIcon = (() => {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        svg.innerHTML = '<line x1="4" y1="6" x2="20" y2="6"></line><circle cx="9" cy="6" r="2" fill="currentColor"></circle><line x1="4" y1="12" x2="20" y2="12"></line><circle cx="15" cy="12" r="2" fill="currentColor"></circle><line x1="4" y1="18" x2="20" y2="18"></line><circle cx="11" cy="18" r="2" fill="currentColor"></circle>';
        return svg;
      })();
      const textTabBtn = h('button', {
        className: 'meme-mode-btn',
        type: 'button',
        'aria-pressed': 'true',
      }, [icon('type'), h('span', { textContent: t('Text') })]);
      const cropTabBtn = h('button', {
        className: 'meme-mode-btn',
        type: 'button',
        'aria-pressed': 'false',
      }, [icon('crop'), h('span', { textContent: t('Crop & rotate') })]);
      const adjustTabBtn = h('button', {
        className: 'meme-mode-btn',
        type: 'button',
        'aria-pressed': 'false',
      }, [slidersIcon, h('span', { textContent: t('Adjust') })]);
      adjustTabBtn.dataset.mode = 'adjust';
      const sizeTabBtn = h('button', {
        className: 'meme-mode-btn',
        type: 'button',
        'aria-pressed': 'false',
      }, [icon('minimize-2'), h('span', { textContent: t('Size') })]);
      sizeTabBtn.dataset.mode = 'size';
      const modeSwitch = h('div', { className: 'meme-mode-switch', role: 'group', 'aria-label': t('Memeify') }, [textTabBtn, cropTabBtn, adjustTabBtn, sizeTabBtn]);

      // Canvas stage + interactive box/crop overlays
      const stageOuter = h('div', { className: 'meme-stage-outer' });
      const stage = h('div', { className: 'meme-stage' });
      const canvas = document.createElement('canvas');
      canvas.className = 'meme-canvas';
      const overlayGuides = h('div', { className: 'meme-overlay-guides', 'aria-hidden': 'true' });
      const guideLinesX = SNAP_GUIDES_X.map((pos) => {
        const line = h('div', { className: 'meme-guide-line meme-guide-v' });
        line.style.left = (pos * 100).toFixed(4) + '%';
        line.dataset.axis = 'x';
        line.dataset.pos = pos.toFixed(4);
        overlayGuides.append(line);
        return { pos, el: line };
      });
      const guideLinesY = SNAP_GUIDES_Y.map((pos) => {
        const line = h('div', { className: 'meme-guide-line meme-guide-h' });
        line.style.top = (pos * 100).toFixed(4) + '%';
        line.dataset.axis = 'y';
        line.dataset.pos = pos.toFixed(4);
        overlayGuides.append(line);
        return { pos, el: line };
      });
      const guideDot = h('div', { className: 'meme-guide-dot' });
      overlayGuides.append(guideDot);
      const overlayBoxes = h('div', { className: 'meme-overlay-boxes' });
      const overlayCrop = h('div', { className: 'meme-overlay-crop hidden' });
      stage.append(canvas, overlayGuides, overlayBoxes, overlayCrop);

      const zoomOutBtn = h('button', {
        className: 'meme-zoom-btn meme-zoom-out',
        type: 'button',
        title: t('Zoom out'),
        'aria-label': t('Zoom out'),
      }, [icon('zoom-out')]);
      const zoomResetBtn = h('button', {
        className: 'meme-zoom-btn meme-zoom-reset',
        type: 'button',
        title: t('Zoom in'),
        'aria-label': t('Zoom in'),
        textContent: t('Fit'),
      });
      const zoomInBtn = h('button', {
        className: 'meme-zoom-btn meme-zoom-in',
        type: 'button',
        title: t('Zoom in'),
        'aria-label': t('Zoom in'),
      }, [icon('zoom-in')]);
      const zoomBar = h('div', {
        className: 'meme-zoom-bar hidden',
        role: 'group',
        'aria-label': t('Zoom in'),
      }, [zoomOutBtn, zoomResetBtn, zoomInBtn]);

      stageOuter.append(stage, zoomBar);

      function updateGuides(active, guideX, guideY) {
        const show = !!active;
        overlayGuides.classList.toggle('is-active', show);
        for (const g of guideLinesX) {
          g.el.classList.toggle('is-snapped', show && guideX !== null && Math.abs(g.pos - guideX) < 1e-6);
        }
        for (const g of guideLinesY) {
          g.el.classList.toggle('is-snapped', show && guideY !== null && Math.abs(g.pos - guideY) < 1e-6);
        }
        const bothLocked = show && guideX !== null && guideY !== null;
        guideDot.classList.toggle('is-snapped', bothLocked);
        if (bothLocked) {
          guideDot.style.left = (guideX * 100).toFixed(4) + '%';
          guideDot.style.top = (guideY * 100).toFixed(4) + '%';
        }
      }

      function hideGuides() {
        updateGuides(false, null, null);
      }

      // Crop overlay frame (4 corner handles + draggable interior)
      const cropFrame = h('div', {
        className: 'meme-crop-frame',
        tabIndex: 0,
        role: 'group',
        'aria-label': t('Crop frame'),
      });
      const handleDefs = [
        { dir: 'nw', cls: 'meme-crop-handle meme-crop-nw' },
        { dir: 'ne', cls: 'meme-crop-handle meme-crop-ne' },
        { dir: 'sw', cls: 'meme-crop-handle meme-crop-sw' },
        { dir: 'se', cls: 'meme-crop-handle meme-crop-se' },
      ];
      for (const hd of handleDefs) {
        const btn = h('button', {
          className: hd.cls,
          type: 'button',
          title: t('Resize crop'),
          'aria-label': t('Resize crop'),
        });
        btn.dataset.dir = hd.dir;
        cropFrame.append(btn);
      }
      overlayCrop.append(cropFrame);

      // ---- Text panel controls ----
      const textInput = document.createElement('textarea');
      textInput.className = 'meme-text-input';
      textInput.rows = 1;
      textInput.setAttribute('dir', 'auto');
      textInput.placeholder = placeholderLabel;
      textInput.setAttribute('aria-label', t('Meme text'));

      const addBoxBtn = h('button', {
        className: 'secondary meme-add-btn',
        type: 'button',
        title: t('Add text'),
        'aria-label': t('Add text'),
      }, [icon('plus')]);

      const inputRow = h('div', { className: 'meme-input-row' }, [textInput, addBoxBtn]);

      const fontSelect = document.createElement('select');
      fontSelect.className = 'meme-font-select';
      fontSelect.setAttribute('aria-label', t('Font'));
      for (const f of MEME_FONTS) {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = f.label;
        fontSelect.append(opt);
      }

      const smallerBtn = h('button', {
        className: 'secondary meme-ctrl-btn',
        type: 'button',
        title: t('Smaller text'),
        'aria-label': t('Smaller text'),
        textContent: 'A−',
      });
      const largerBtn = h('button', {
        className: 'secondary meme-ctrl-btn',
        type: 'button',
        title: t('Larger text'),
        'aria-label': t('Larger text'),
        textContent: 'A+',
      });
      const capsBtn = h('button', {
        className: 'secondary meme-ctrl-btn meme-caps-btn',
        type: 'button',
        title: t('All caps'),
        'aria-label': t('All caps'),
        'aria-pressed': 'true',
        textContent: 'AA',
      });

      const alignDefs = [
        { id: 'left', icon: 'align-left', label: t('Align left') },
        { id: 'center', icon: 'align-center', label: t('Align center') },
        { id: 'right', icon: 'align-right', label: t('Align right') },
      ];
      const alignBtns = alignDefs.map((a) => {
        const b = h('button', {
          className: 'secondary meme-ctrl-btn meme-align-btn',
          type: 'button',
          title: a.label,
          'aria-label': a.label,
          'aria-pressed': a.id === 'center' ? 'true' : 'false',
        }, [icon(a.icon)]);
        b.dataset.align = a.id;
        b.addEventListener('click', () => {
          const cur = getActive();
          if (!cur) return;
          cur.align = a.id;
          syncControls();
          drawNow();
        });
        return b;
      });
      const alignGroup = h('div', { className: 'meme-align-group', role: 'group', 'aria-label': t('Align center') }, alignBtns);

      const inkLabels = {
        white: t('White text with black border'),
        black: t('Black text with white border'),
        yellow: t('Yellow text with black border'),
      };
      const inkClasses = {
        white: 'meme-ink-white',
        black: 'meme-ink-black',
        yellow: 'meme-ink-yellow',
      };
      const inkBtns = MEME_INKS.map((ink) => {
        const b = h('button', {
          className: 'meme-ink-btn ' + inkClasses[ink.id],
          type: 'button',
          title: inkLabels[ink.id],
          'aria-label': inkLabels[ink.id],
          'aria-pressed': 'false',
        });
        b.dataset.ink = ink.id;
        b.addEventListener('click', () => {
          const cur = getActive();
          if (!cur) return;
          cur.ink = ink.id;
          syncControls();
          scheduleDraw();
        });
        return b;
      });
      const inkGroup = h('div', { className: 'meme-ink-group' }, inkBtns);
      const sizeGroup = h('div', { className: 'meme-size-group' }, [smallerBtn, largerBtn, capsBtn]);
      const controls = h('div', { className: 'meme-controls' }, [fontSelect, sizeGroup, alignGroup, inkGroup]);
      const textTools = h('div', { className: 'meme-tool-pane' }, [inputRow, controls]);

      // ---- Crop & rotate panel controls ----
      let morePresetsOpen = false;
      const makePresetBtn = (p) => {
        const b = h('button', {
          className: 'secondary meme-preset-btn',
          type: 'button',
          'aria-pressed': p.id === activePreset ? 'true' : 'false',
          textContent: p.id === 'free' ? t('Free') : p.id,
        });
        b.dataset.preset = p.id;
        b.addEventListener('click', () => {
          if (b.disabled) return;
          const rot = rotatedDimensions(baseW, baseH, rotate);
          if (p.ratio && !canFitCropPreset(rot.width, rot.height, p.ratio)) return;
          activePreset = p.id;
          autoCropNotice = false;
          if (p.ratio) {
            crop = normalizeCrop(fitCropToRatio(rot.width, rot.height, p.ratio));
          }
          syncControls();
          drawNow();
        });
        return b;
      };
      const primaryPresetBtns = CROP_PRESETS.map(makePresetBtn);
      const morePresetBtns = MORE_CROP_PRESETS.map(makePresetBtn);
      const presetBtns = [...primaryPresetBtns, ...morePresetBtns];
      const morePresetsBtn = h('button', {
        className: 'secondary meme-preset-btn meme-preset-more-btn',
        type: 'button',
        title: t('More'),
        'aria-label': t('More'),
        'aria-expanded': 'false',
        textContent: '…',
      });
      morePresetsBtn.addEventListener('click', () => {
        morePresetsOpen = !morePresetsOpen;
        syncControls();
        sizeStage(); // two rows of buttons come or go, and the stage's room with them
        drawNow();
      });
      const presetGroup = h('div', { className: 'meme-preset-group' }, [...primaryPresetBtns, morePresetsBtn]);
      const morePresetGroup = h('div', { className: 'meme-preset-more hidden' }, morePresetBtns);

      const rotLeftBtn = h('button', {
        className: 'secondary meme-ctrl-btn meme-rot-btn',
        type: 'button',
        title: t('Rotate left'),
        'aria-label': t('Rotate left'),
      }, [icon('rotate-ccw')]);
      const rotRightBtn = h('button', {
        className: 'secondary meme-ctrl-btn meme-rot-btn',
        type: 'button',
        title: t('Rotate right'),
        'aria-label': t('Rotate right'),
      }, [icon('rotate-cw')]);
      const resetCropBtn = h('button', {
        className: 'ghost meme-crop-reset',
        type: 'button',
        textContent: t('Reset crop'),
      });
      const dimReadout = h('span', { className: 'meme-dim-readout' });
      const cropActions = h('div', { className: 'meme-crop-actions' }, [rotLeftBtn, rotRightBtn, resetCropBtn, dimReadout]);
      const cropTools = h('div', { className: 'meme-tool-pane hidden' }, [presetGroup, morePresetGroup, cropActions]);

      // ---- Size & compression panel controls ----
      const activeSizePresets = isAnimatedGif ? GIF_SIZE_PRESETS : SIZE_PRESETS;
      const sizePresetBtns = activeSizePresets.map((edge) => {
        const b = h('button', {
          className: 'secondary meme-preset-btn meme-size-preset-btn',
          type: 'button',
          'aria-pressed': edge == null ? 'true' : 'false',
          textContent: edge == null ? t('Original') : String(edge),
        });
        b.dataset.maxEdge = edge == null ? 'original' : String(edge);
        return b;
      });
      const sizePresetGroup = h('div', { className: 'meme-preset-group meme-size-presets', role: 'group', 'aria-label': t('Size') }, sizePresetBtns);

      const sizeWInput = document.createElement('input');
      sizeWInput.type = 'number';
      sizeWInput.inputMode = 'numeric';
      sizeWInput.className = 'meme-size-input meme-size-w';
      sizeWInput.setAttribute('aria-label', t('Width'));

      const sizeHInput = document.createElement('input');
      sizeHInput.type = 'number';
      sizeHInput.inputMode = 'numeric';
      sizeHInput.className = 'meme-size-input meme-size-h';
      sizeHInput.setAttribute('aria-label', t('Height'));

      const sizeDoubleBtn = h('button', {
        className: 'secondary meme-preset-btn meme-size-double hidden',
        type: 'button',
        textContent: '2\u00d7',
        title: t('Double size'),
        'aria-label': t('Double size'),
        'aria-pressed': 'false',
      });
      const resetSizeBtn = h('button', {
        className: 'ghost meme-crop-reset meme-size-reset hidden',
        type: 'button',
        textContent: t('Reset size'),
      });
      const sizeDimsRow = h('div', { className: 'meme-size-dims-row' }, [
        h('div', { className: 'meme-size-dims' }, [
          sizeWInput,
          h('span', { className: 'meme-size-sep', textContent: '\u00d7', 'aria-hidden': 'true' }),
          sizeHInput,
          h('span', { className: 'meme-size-unit', textContent: 'px', 'aria-hidden': 'true' }),
        ]),
        sizeDoubleBtn,
        resetSizeBtn,
      ]);

      let formatBtns = [];
      let qualityInput = null;
      let qualityValEl = null;
      let gifColorBtns = [];
      let gifHalfFpsBtn = null;
      let compressControls = null;

      if (isAnimatedGif) {
        gifColorBtns = GIF_COLOR_PRESETS.map((n) => {
          const b = h('button', {
            className: 'secondary meme-preset-btn meme-gif-color-btn',
            type: 'button',
            'aria-pressed': n === 256 ? 'true' : 'false',
            textContent: String(n),
          });
          b.dataset.colors = String(n);
          return b;
        });
        gifHalfFpsBtn = h('button', {
          className: 'secondary meme-preset-btn meme-gif-fps-btn',
          type: 'button',
          'aria-pressed': 'false',
          textContent: t('Half FPS'),
        });
        const gifColorGroup = h('div', { className: 'meme-size-inline-group', role: 'group', 'aria-label': t('Colors') }, [
          h('span', { className: 'meme-size-label', textContent: t('Colors') }),
          ...gifColorBtns,
        ]);
        compressControls = h('div', { className: 'meme-size-compress-row' }, [gifColorGroup, gifHalfFpsBtn]);
      } else {
        const formatLabels = {
          auto: t('Auto'),
          'image/webp': 'WebP',
          'image/jpeg': 'JPEG',
          'image/png': 'PNG',
        };
        formatBtns = OUTPUT_FORMATS.map((fmt) => {
          const b = h('button', {
            className: 'secondary meme-preset-btn meme-format-btn',
            type: 'button',
            'aria-pressed': fmt === 'auto' ? 'true' : 'false',
            textContent: formatLabels[fmt],
          });
          b.dataset.format = fmt;
          return b;
        });
        const formatGroup = h('div', { className: 'meme-format-group', role: 'group', 'aria-label': t('Format') }, formatBtns);

        qualityInput = document.createElement('input');
        qualityInput.type = 'range';
        qualityInput.className = 'meme-quality-slider';
        qualityInput.min = String(Math.round(MIN_QUALITY * 100));
        qualityInput.max = String(Math.round(MAX_QUALITY * 100));
        qualityInput.step = '5';
        qualityInput.value = String(Math.round(DEFAULT_QUALITY * 100));
        qualityInput.setAttribute('aria-label', t('Quality'));
        qualityValEl = h('span', { className: 'meme-quality-val', textContent: Math.round(DEFAULT_QUALITY * 100) + '%' });
        const qualityRow = h('div', { className: 'meme-quality-row' }, [
          h('span', { className: 'meme-size-label', textContent: t('Quality') }),
          qualityInput,
          qualityValEl,
        ]);
        compressControls = h('div', { className: 'meme-size-compress-col' }, [formatGroup, qualityRow]);
      }

      const sizeSummaryEl = h('div', { className: 'meme-size-summary', role: 'status', 'aria-live': 'polite' });
      const sizeTools = h('div', { className: 'meme-tool-pane meme-size-pane hidden' }, [
        sizePresetGroup,
        sizeDimsRow,
        compressControls,
        sizeSummaryEl,
      ]);

      const hintEl = h('p', { className: 'meme-hint', role: 'status', 'aria-live': 'polite' });
      const errEl = h('p', { className: 'error meme-err' });
      errEl.setAttribute('role', 'alert');

      // Footer: Download + optional Reset on left; Cancel + Apply on right
      const downloadBtn = h('button', {
        className: 'ghost meme-icon-foot',
        type: 'button',
        title: t('Download image'),
        'aria-label': t('Download image'),
      }, [icon('download')]);
      const resetBtn = h('button', {
        className: 'ghost meme-reset-btn' + (hadExistingMeme ? '' : ' hidden'),
        type: 'button',
        textContent: t('Reset'),
      });
      const cancelBtn = h('button', {
        className: 'ghost',
        type: 'button',
        textContent: t('Cancel'),
      });
      const applyBtn = h('button', {
        className: 'primary meme-apply-btn',
        type: 'button',
        textContent: t('Apply'),
      });
      const footLeft = h('div', { className: 'meme-foot-left' }, [downloadBtn, resetBtn]);
      const footRight = h('div', { className: 'meme-foot-right' }, [cancelBtn, applyBtn]);
      const foot = h('div', { className: 'meme-foot' }, [footLeft, footRight]);

      // ---- Adjust panel (brightness, contrast, saturation, warmth, vignette, sharpness + B&W/Sepia/Invert) ----
      const adjustControls = new Map();
      const adjustGrid = h('div', { className: 'meme-adjust-grid' });
      for (const field of ADJUST_FIELDS) {
        const labelEl = h('span', {
          className: 'meme-adjust-label',
          textContent: t(field.label),
          title: t('Double-click to reset'),
        });
        const input = document.createElement('input');
        input.type = 'range';
        input.className = 'meme-adjust-slider';
        input.min = String(field.min);
        input.max = String(field.max);
        input.step = '1';
        input.value = String(field.def);
        input.setAttribute('aria-label', t(field.label));
        input.dataset.adjust = field.key;
        const valEl = h('span', { className: 'meme-adjust-val', textContent: '0' });
        const row = h('label', { className: 'meme-adjust-row' }, [labelEl, input, valEl]);
        adjustGrid.append(row);
        adjustControls.set(field.key, { field, input, valEl, labelEl });
      }
      const bwQuickBtn = h('button', {
        className: 'secondary meme-preset-btn meme-color-quick-btn',
        type: 'button',
        'aria-pressed': 'false',
        textContent: t('B&W'),
      });
      const sepiaQuickBtn = h('button', {
        className: 'secondary meme-preset-btn meme-color-quick-btn',
        type: 'button',
        'aria-pressed': 'false',
        textContent: t('Sepia'),
      });
      const invertQuickBtn = h('button', {
        className: 'secondary meme-preset-btn meme-color-quick-btn',
        type: 'button',
        'aria-pressed': 'false',
        textContent: t('Invert'),
      });
      const resetAdjustBtn = h('button', {
        className: 'ghost meme-size-reset meme-color-reset hidden',
        type: 'button',
        textContent: t('Reset adjustments'),
      });
      const adjustActions = h('div', { className: 'meme-color-actions' }, [
        bwQuickBtn,
        sepiaQuickBtn,
        invertQuickBtn,
        resetAdjustBtn,
      ]);
      const sepiaToneBtns = new Map();
      const sepiaToneGroup = h('div', {
        className: 'meme-tone-group',
        role: 'group',
        'aria-label': t('Sepia style'),
      });
      for (const tone of SEPIA_TONES) {
        const swatch = h('span', { className: 'meme-tone-swatch', 'aria-hidden': 'true' });
        swatch.style.background = tone.swatch;
        const btn = h('button', {
          className: 'secondary meme-preset-btn meme-tone-btn',
          type: 'button',
          'aria-pressed': 'false',
        }, [swatch, document.createTextNode(t(tone.label))]);
        btn.dataset.sepiaTone = tone.id;
        sepiaToneGroup.append(btn);
        sepiaToneBtns.set(tone.id, btn);
      }
      const sepiaAmtLabel = h('span', {
        className: 'meme-adjust-label meme-sepia-amt-label',
        textContent: t('Strength'),
        title: t('Double-click to reset'),
      });
      const sepiaAmtInput = document.createElement('input');
      sepiaAmtInput.type = 'range';
      sepiaAmtInput.className = 'meme-adjust-slider';
      sepiaAmtInput.min = '0';
      sepiaAmtInput.max = '100';
      sepiaAmtInput.step = '1';
      sepiaAmtInput.value = '100';
      sepiaAmtInput.setAttribute('aria-label', t('Sepia strength'));
      sepiaAmtInput.dataset.adjust = 'sepiaAmount';
      const sepiaAmtVal = h('span', { className: 'meme-adjust-val meme-sepia-amt-val', textContent: '100%' });
      const sepiaAmtRow = h('label', { className: 'meme-adjust-row meme-sepia-amt-row' }, [
        sepiaAmtLabel,
        sepiaAmtInput,
        sepiaAmtVal,
      ]);
      const sepiaTray = h('div', { className: 'meme-sepia-tray hidden' }, [sepiaToneGroup, sepiaAmtRow]);
      const adjustTools = h('div', { className: 'meme-tools meme-adjust-tools hidden' }, [
        adjustGrid,
        adjustActions,
        sepiaTray,
      ]);

      card.append(closeBtn, head, modeSwitch, stageOuter, textTools, cropTools, adjustTools, sizeTools, hintEl, errEl, foot);
      backdrop.append(card);
      document.body.append(backdrop);

      function autoGrowInput() {
        textInput.style.overflowY = 'hidden';
        textInput.style.height = 'auto';
        const borderY = textInput.offsetHeight - textInput.clientHeight;
        const next = Math.max(36, textInput.scrollHeight + borderY);
        textInput.style.height = Math.min(82, next) + 'px';
        textInput.style.overflowY = next > 82 ? 'auto' : 'hidden';
      }

      function formatShortLabel(mime) {
        if (mime === 'image/webp') return 'WebP';
        if (mime === 'image/png') return 'PNG';
        if (mime === 'image/gif') return 'GIF';
        return 'JPEG';
      }

      function currentEffectiveFormat() {
        if (isAnimatedGif) return 'image/gif';
        return resolveStaticFormat(sourceMime || sourceBlob.type || 'image/jpeg', sourceHasAlpha, output && output.format);
      }

      function currentEstimateKey() {
        return JSON.stringify(serializeMemeState(boxes, { rotate, crop, adjust, output }));
      }

      function renderSizeSummary() {
        const cropCheck = currentCropValidation();
        if (!cropCheck.ok) {
          sizeSummaryEl.textContent = '';
          sizeSummaryEl.classList.remove('is-larger', 'is-smaller');
          return;
        }
        const outDims = resolveOutputDimensions(cropCheck.width, cropCheck.height, output, exportMaxEdge);
        const key = currentEstimateKey();
        const ready = lastEstimate && lastEstimateKey === key;
        const fmt = formatShortLabel(ready ? lastEstimate.mime : currentEffectiveFormat());
        const origBytes = sourceBlob.size || 0;
        if (!ready) {
          sizeSummaryEl.textContent = `${outDims.width} × ${outDims.height} · ${fmt} · …`;
          sizeSummaryEl.classList.remove('is-larger', 'is-smaller');
          return;
        }
        const estBytes = lastEstimate.bytes;
        const pct = origBytes > 0 ? Math.round(((estBytes - origBytes) / origBytes) * 100) : 0;
        const sign = pct > 0 ? '+' : (pct < 0 ? '−' : '');
        const delta = origBytes > 0 ? ` (${sign}${Math.abs(pct)}%)` : '';
        sizeSummaryEl.textContent = `${outDims.width} × ${outDims.height} · ${fmt} · ${formatBytes(origBytes)} → ${formatBytes(estBytes)}${delta}`;
        sizeSummaryEl.classList.toggle('is-larger', origBytes > 0 && estBytes > origBytes);
        sizeSummaryEl.classList.toggle('is-smaller', origBytes > 0 && estBytes < origBytes);
      }

      function syncZoomControls() {
        const isSize = mode === 'size';
        const zoomed = sizeZoom > MIN_SIZE_ZOOM + 0.001;
        zoomBar.classList.toggle('hidden', !isSize);
        stage.classList.toggle('is-size-zoomable', isSize);
        stage.classList.toggle('is-zoomed', isSize && zoomed);
        if (!isSize) stage.classList.remove('is-panning');
        zoomOutBtn.disabled = busy || !zoomed;
        zoomInBtn.disabled = busy || sizeZoom >= MAX_SIZE_ZOOM - 0.001;
        zoomResetBtn.disabled = busy;
        zoomResetBtn.textContent = zoomed ? formatZoomLabel(sizeZoom) : t('Fit');
        const resetLabel = zoomed ? t('Reset zoom') : t('Zoom in');
        zoomResetBtn.title = resetLabel;
        zoomResetBtn.setAttribute('aria-label', resetLabel);
      }

      function currentSizeArtboardFit() {
        const cropRect = currentCropRect();
        const out = resolveOutputDimensions(cropRect.sw, cropRect.sh, output, exportMaxEdge);
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        return computeArtboardFit(canvas.width || stageCssW || 1, canvas.height || stageCssH || 1, out.width, out.height, 10 * dpr);
      }

      function setSizeZoom(nextZoom, focusX = 0.5, focusY = 0.5) {
        const bounds = currentSizeArtboardFit();
        const vp = zoomViewportAt({ zoom: sizeZoom, panX: sizePanX, panY: sizePanY }, nextZoom, focusX, focusY, bounds);
        sizeZoom = vp.zoom;
        sizePanX = vp.panX;
        sizePanY = vp.panY;
        syncZoomControls();
        drawNow();
      }

      function resetSizeZoom() {
        sizeZoom = MIN_SIZE_ZOOM;
        sizePanX = 0.5;
        sizePanY = 0.5;
      }

      function scheduleSizeEstimate(immediate = false) {
        if (closed || mode !== 'size' || !currentCropValidation().ok) return;
        const key = currentEstimateKey();
        if (lastEstimate && lastEstimateKey === key && previewEncoded && previewEncoded.key === key) {
          renderSizeSummary();
          return;
        }
        if (estimateTimer) {
          clearTimeout(estimateTimer);
          estimateTimer = null;
        }
        renderSizeSummary();
        const seq = ++estimateSeq;
        const delay = immediate ? 0 : (isAnimatedGif ? 380 : 140);
        estimateTimer = setTimeout(async () => {
          estimateTimer = null;
          if (closed || seq !== estimateSeq || !currentCropValidation().ok) return;
          try {
            const state = serializeMemeState(boxes, { rotate, crop, adjust, output });
            const res = await renderMemeBlob(sourceBlob, state, {
              mimeHint: sourceMime,
              decodedGif: isAnimatedGif ? decodedGif : null,
              decodedBitmap: isAnimatedGif ? null : imgBmp,
              isCancelled: () => closed || seq !== estimateSeq,
            });
            if (!res || closed || seq !== estimateSeq) return;
            lastEstimate = { bytes: res.blob.size, mime: res.mime, dim: res.dim };
            lastEstimateKey = key;
            renderSizeSummary();

            // Decode the actual encoded output so zooming in on Size mode shows real
            // compression artifacts, sharpness, and (for GIFs) palette/FPS changes.
            if (isAnimatedGif) {
              const bytes = new Uint8Array(await res.blob.arrayBuffer());
              if (closed || seq !== estimateSeq) return;
              const dec = decodeGif(bytes);
              if (dec && dec.frames && dec.frames.length) {
                clearPreviewEncoded();
                previewEncoded = { key, gif: dec, gifCanvas: null, gifCtx: null, gifRenderedIdx: -1 };
                if (mode === 'size') drawNow();
              }
            } else if (typeof createImageBitmap === 'function') {
              const bmp = await createImageBitmap(res.blob);
              if (closed || seq !== estimateSeq) {
                if (bmp && typeof bmp.close === 'function') bmp.close();
                return;
              }
              clearPreviewEncoded();
              previewEncoded = { key, bitmap: bmp };
              if (mode === 'size') drawNow();
            }
          } catch (_) {
            // Keep prior/placeholder readout if transient encode fails.
          }
        }, delay);
      }

      function syncControls() {
        const cropCheck = currentCropValidation();
        const isText = mode === 'text';
        const isCrop = mode === 'crop';
        const isAdjust = mode === 'adjust';
        const isSize = mode === 'size';

        textTabBtn.classList.toggle('is-active', isText);
        textTabBtn.setAttribute('aria-pressed', isText ? 'true' : 'false');
        textTabBtn.disabled = busy || (!isText && !cropCheck.ok);

        cropTabBtn.classList.toggle('is-active', isCrop);
        cropTabBtn.setAttribute('aria-pressed', isCrop ? 'true' : 'false');
        cropTabBtn.disabled = busy;

        adjustTabBtn.classList.toggle('is-active', isAdjust);
        adjustTabBtn.setAttribute('aria-pressed', isAdjust ? 'true' : 'false');
        adjustTabBtn.disabled = busy || (!isAdjust && !cropCheck.ok);

        sizeTabBtn.classList.toggle('is-active', isSize);
        sizeTabBtn.setAttribute('aria-pressed', isSize ? 'true' : 'false');
        sizeTabBtn.disabled = busy || (!isSize && !cropCheck.ok);

        textTools.classList.toggle('hidden', !isText);
        cropTools.classList.toggle('hidden', !isCrop);
        adjustTools.classList.toggle('hidden', !isAdjust);
        sizeTools.classList.toggle('hidden', !isSize);

        const normAdj = normalizeAdjust(adjust) || {};
        for (const [key, ctrl] of adjustControls) {
          const val = normAdj[key] != null ? normAdj[key] : ctrl.field.def;
          ctrl.input.disabled = busy;
          if (Number(ctrl.input.value) !== val) ctrl.input.value = String(val);
          ctrl.valEl.textContent = val > 0 ? `+${val}` : String(val);
        }
        const activeSepiaTone = normAdj.sepia || null;
        const isSepia = !!activeSepiaTone;
        const isBw = normAdj.saturation === -100 && !isSepia;
        const isInvert = normAdj.invert === true;
        bwQuickBtn.classList.toggle('is-active', isBw);
        bwQuickBtn.setAttribute('aria-pressed', isBw ? 'true' : 'false');
        bwQuickBtn.disabled = busy;
        sepiaQuickBtn.classList.toggle('is-active', isSepia);
        sepiaQuickBtn.setAttribute('aria-pressed', isSepia ? 'true' : 'false');
        sepiaQuickBtn.setAttribute('aria-expanded', isSepia ? 'true' : 'false');
        sepiaQuickBtn.disabled = busy;
        invertQuickBtn.classList.toggle('is-active', isInvert);
        invertQuickBtn.setAttribute('aria-pressed', isInvert ? 'true' : 'false');
        invertQuickBtn.disabled = busy;
        const wasTrayHidden = sepiaTray.classList.contains('hidden');
        sepiaTray.classList.toggle('hidden', !isSepia);
        for (const [tid, btn] of sepiaToneBtns) {
          const active = tid === activeSepiaTone;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
          btn.disabled = busy;
        }
        const curSepiaAmt = normAdj.sepiaAmount != null ? normAdj.sepiaAmount : 100;
        sepiaAmtInput.disabled = busy || !isSepia;
        if (Number(sepiaAmtInput.value) !== curSepiaAmt) sepiaAmtInput.value = String(curSepiaAmt);
        sepiaAmtVal.textContent = curSepiaAmt + '%';
        if (wasTrayHidden !== !isSepia && mode === 'adjust') {
          sizeStage();
        }
        const hasAdj = hasAdjustEdits(adjust);
        resetAdjustBtn.classList.toggle('hidden', !hasAdj);
        resetAdjustBtn.disabled = busy || !hasAdj;
        overlayBoxes.classList.toggle('hidden', !isText);
        overlayCrop.classList.toggle('hidden', !isCrop);
        syncZoomControls();

        const cur = getActive();
        const hasBox = !!cur;
        textInput.disabled = !hasBox;
        fontSelect.disabled = !hasBox;
        smallerBtn.disabled = !hasBox || cur.size <= MIN_SIZE + 0.001;
        largerBtn.disabled = !hasBox || cur.size >= MAX_SIZE - 0.001;
        capsBtn.disabled = !hasBox;
        addBoxBtn.disabled = busy || boxes.length >= MAX_BOXES;
        for (const b of alignBtns) b.disabled = !hasBox;
        for (const b of inkBtns) b.disabled = !hasBox;

        if (cur) {
          if (textInput.value !== cur.text) textInput.value = cur.text;
          fontSelect.value = cur.font;
          capsBtn.setAttribute('aria-pressed', cur.caps ? 'true' : 'false');
          capsBtn.classList.toggle('is-active', !!cur.caps);
          const curAlign = normalizeAlign(cur.align);
          for (const b of alignBtns) {
            const on = b.dataset.align === curAlign;
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.classList.toggle('is-active', on);
          }
          for (const b of inkBtns) {
            const on = b.dataset.ink === cur.ink;
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.classList.toggle('is-active', on);
          }
        } else {
          textInput.value = '';
          capsBtn.setAttribute('aria-pressed', 'false');
          capsBtn.classList.remove('is-active');
          for (const b of alignBtns) {
            b.setAttribute('aria-pressed', 'false');
            b.classList.remove('is-active');
          }
          for (const b of inkBtns) {
            b.setAttribute('aria-pressed', 'false');
            b.classList.remove('is-active');
          }
        }
        autoGrowInput();

        // Crop controls & readout
        const rotDims = rotatedDimensions(baseW, baseH, rotate);
        const sizeLimitMsg = t('Crop must stay within 3:1 and at least 200 × 200 px.');
        for (const b of presetBtns) {
          const p = ALL_CROP_PRESETS.find((x) => x.id === b.dataset.preset);
          const allowed = !p || canFitCropPreset(rotDims.width, rotDims.height, p.ratio);
          const on = allowed && b.dataset.preset === activePreset;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
          b.disabled = busy || !allowed;
          if (!allowed) b.title = sizeLimitMsg;
          else b.removeAttribute('title');
        }
        const anyExtraAllowed = MORE_CROP_PRESETS.some((p) => canFitCropPreset(rotDims.width, rotDims.height, p.ratio));
        if (!anyExtraAllowed) morePresetsOpen = false;
        const extraPresetActive = anyExtraAllowed && MORE_CROP_PRESETS.some((p) => p.id === activePreset);
        morePresetGroup.classList.toggle('hidden', !morePresetsOpen);
        morePresetsBtn.classList.toggle('is-active', morePresetsOpen || extraPresetActive);
        morePresetsBtn.setAttribute('aria-expanded', morePresetsOpen ? 'true' : 'false');
        morePresetsBtn.disabled = busy || !anyExtraAllowed;
        morePresetsBtn.title = anyExtraAllowed ? t('More') : sizeLimitMsg;
        rotLeftBtn.disabled = busy;
        rotRightBtn.disabled = busy;
        const fullValid = validateDimensions(rotDims.width, rotDims.height).ok;
        resetCropBtn.disabled = busy || (!hasCrop(crop) && rotate === 0) || (!fullValid && !hasCrop(crop));
        resetCropBtn.classList.toggle('hidden', !hasCrop(crop) && rotate === 0);

        const baseOut = exportDimensions(cropCheck.width, cropCheck.height, exportMaxEdge);
        const outDims = resolveOutputDimensions(cropCheck.width, cropCheck.height, output, exportMaxEdge);
        dimReadout.textContent = `${outDims.width} × ${outDims.height}`;
        dimReadout.classList.toggle('is-invalid', !cropCheck.ok);

        // Size & compression controls
        const edgeRange = outputEdgeRange(baseOut, exportMaxEdge);
        const { baseMax, minEdge } = edgeRange;
        const outMax = Math.max(outDims.width, outDims.height);
        const activeEdge = outMax === baseMax ? null : outMax;
        // 2× owns the highlight when a numeric preset happens to equal the doubled edge.
        const dblEdge = doubleEdge(cropCheck.width, cropCheck.height, exportMaxEdge);
        const dblOn = dblEdge !== null && outMax === dblEdge;
        for (const b of sizePresetBtns) {
          const raw = b.dataset.maxEdge;
          if (raw === 'original') {
            const on = activeEdge === null;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.disabled = busy;
          } else {
            const edge = Number(raw);
            const allowed = edge !== baseMax && edge >= minEdge && edge <= edgeRange.maxEdge;
            const on = allowed && activeEdge === edge && !dblOn;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.disabled = busy || !allowed;
          }
        }
        sizeDoubleBtn.classList.toggle('hidden', dblEdge === null);
        sizeDoubleBtn.classList.toggle('is-active', dblOn);
        sizeDoubleBtn.setAttribute('aria-pressed', dblOn ? 'true' : 'false');
        sizeDoubleBtn.disabled = busy || !cropCheck.ok || dblEdge === null;
        const minDims = scaleToEdge(baseOut.width, baseOut.height, minEdge);
        const maxDims = scaleToEdge(baseOut.width, baseOut.height, edgeRange.maxEdge);
        sizeWInput.min = String(minDims.width);
        sizeWInput.max = String(maxDims.width);
        sizeHInput.min = String(minDims.height);
        sizeHInput.max = String(maxDims.height);
        sizeWInput.disabled = busy || !cropCheck.ok || edgeRange.maxEdge <= minEdge;
        sizeHInput.disabled = busy || !cropCheck.ok || edgeRange.maxEdge <= minEdge;
        if (document.activeElement !== sizeWInput) sizeWInput.value = String(outDims.width);
        if (document.activeElement !== sizeHInput) sizeHInput.value = String(outDims.height);

        const hasOutEdits = hasOutputEdits(output, { isGif: isAnimatedGif });
        resetSizeBtn.classList.toggle('hidden', !hasOutEdits);
        resetSizeBtn.disabled = busy || !hasOutEdits;

        if (isAnimatedGif) {
          const curColors = (output && output.gifColors) || 256;
          for (const b of gifColorBtns) {
            const on = Number(b.dataset.colors) === curColors;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.disabled = busy;
          }
          if (gifHalfFpsBtn) {
            const canThin = decodedGif.frames.length >= 4;
            const on = canThin && !!(output && output.gifHalfFps);
            gifHalfFpsBtn.classList.toggle('is-active', on);
            gifHalfFpsBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
            gifHalfFpsBtn.disabled = busy || !canThin;
          }
        } else {
          const reqFmt = (output && output.format) || 'auto';
          for (const b of formatBtns) {
            const on = b.dataset.format === reqFmt;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.disabled = busy;
          }
          if (qualityInput && qualityValEl) {
            const isExplicitPng = reqFmt === 'image/png';
            const qPct = Math.round(((output && output.quality != null) ? output.quality : DEFAULT_QUALITY) * 100);
            qualityInput.disabled = busy || isExplicitPng;
            if (isExplicitPng) qualityInput.title = t('PNG is lossless');
            else qualityInput.removeAttribute('title');
            if (Number(qualityInput.value) !== qPct) qualityInput.value = String(qPct);
            qualityValEl.textContent = isExplicitPng ? '—' : `${qPct}%`;
          }
        }

        if (isSize) renderSizeSummary();

        if (!cropCheck.ok) {
          hintEl.textContent = '';
          errEl.textContent = t('Crop must stay within 3:1 and at least 200 × 200 px.');
        } else {
          if (errEl.textContent === t('Crop must stay within 3:1 and at least 200 × 200 px.')) errEl.textContent = '';
          if (dismissGuardNotice) {
            hintEl.textContent = t('Apply to keep your changes, or Cancel to close.');
          } else if (isCrop && autoCropNotice) {
            hintEl.textContent = t('Wide or tall images need a crop (up to 3:1). Adjust the frame to continue.');
          } else {
            hintEl.textContent = '';
          }
        }

        const hasEdits = hasMemeEdits({ boxes, rotate, crop, adjust, output });
        const canApply = cropCheck.ok && (hasEdits || hadExistingMeme);
        applyBtn.disabled = busy || !canApply;
        downloadBtn.disabled = busy || !cropCheck.ok;
        resetBtn.disabled = busy;
      }

      // Fits the active stage inside stageOuter while preserving exact aspect ratio and
      // respecting stageOuter's padding so corner handles are never clipped. In Size mode,
      // the stage spans the full artboard area edge-to-edge so zooming expands across the
      // entire preview instead of cropping inside a small fitted box.
      function sizeStage() {
        const isTab = document.body.classList.contains('compose-page');
        const maxOuterH = isTab
          ? Math.min(440, Math.round(window.innerHeight * 0.5))
          : Math.min(280, Math.round(window.innerHeight * 0.36));

        if (mode === 'size') {
          stageOuter.classList.add('is-size-artboard');
          stageOuter.classList.remove('is-tall-scroll');
          const artW = Math.max(160, stageOuter.clientWidth || (card.clientWidth - 36) || 260);
          const artH = Math.max(160, maxOuterH - 2);
          stageOuter.style.maxHeight = (artH + 2) + 'px';
          stageCssW = artW;
          stageCssH = artH;
          stage.style.width = stageCssW + 'px';
          stage.style.height = stageCssH + 'px';
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          canvas.width = Math.max(1, Math.round(stageCssW * dpr));
          canvas.height = Math.max(1, Math.round(stageCssH * dpr));
          canvas.style.width = stageCssW + 'px';
          canvas.style.height = stageCssH + 'px';
          card.classList.toggle('is-overflowing', card.scrollHeight > card.clientHeight + 1);
          return;
        }

        stageOuter.classList.remove('is-size-artboard');
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(stageOuter) : null;
        const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 20;
        const padY = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 20;
        const availW = Math.max(160, (stageOuter.clientWidth - padX) || (card.clientWidth - 48) || 260);
        const maxH = maxOuterH - padY;

        let srcW;
        let srcH;
        if (mode === 'crop') {
          const rot = rotatedDimensions(baseW, baseH, rotate);
          srcW = rot.width;
          srcH = rot.height;
        } else {
          const rect = currentCropRect();
          const out = resolveOutputDimensions(rect.sw, rect.sh, output, exportMaxEdge);
          srcW = out.width;
          srcH = out.height;
        }

        const fit = (h) => {
          let scale = Math.min(availW / srcW, Math.max(80, h) / srcH, 2);
          // On very tall uncropped images in Crop mode, avoid crushing them into a skinny
          // sliver: hold a usable width and let stageOuter scroll vertically instead.
          const minUsableW = Math.min(availW, isTab ? 220 : 150);
          if (mode === 'crop' && srcW * scale < minUsableW && srcH > srcW) {
            scale = minUsableW / srcW;
          }
          stageCssW = Math.max(24, Math.round(srcW * scale));
          stageCssH = Math.max(24, Math.round(srcH * scale));
          stageOuter.classList.toggle('is-tall-scroll', stageCssH > maxH + 2);
          stage.style.width = stageCssW + 'px';
          stage.style.height = stageCssH + 'px';
        };
        stageOuter.style.maxHeight = (Math.max(120, maxH) + padY) + 'px';
        fit(maxH);
        // NO TALLER THAN THE ROOM THE DIALOG LEAVES IT. The dialog has a height limit and
        // the stage is the part of it that gives: with More sizes open (two more rows of
        // buttons), or a short window, the frame squeezed it below the picture, and the
        // crop frame's top and bottom handles were drawn outside it and clipped. Measured
        // after the stage is sized, so closing More sizes gives the picture its room back.
        if (!stageOuter.classList.contains('is-tall-scroll')) {
          const room = stageOuter.clientHeight - padY;
          if (room >= 40 && stageCssH > room + 1) fit(room);
        }
        // Too short a window for even the smallest picture: the card scrolls, and the row
        // with Apply, held at its bottom, takes a surface so nothing shows through it.
        card.classList.toggle('is-overflowing', card.scrollHeight > card.clientHeight + 1);
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.max(1, Math.round(stageCssW * dpr));
        canvas.height = Math.max(1, Math.round(stageCssH * dpr));
        canvas.style.width = stageCssW + 'px';
        canvas.style.height = stageCssH + 'px';
      }

      function setMode(next) {
        if (next === mode) return;
        hideGuides();
        if (next === 'text' || next === 'adjust' || next === 'size') {
          if (!currentCropValidation().ok) return;
          autoCropNotice = false;
        }
        if (next === 'text') {
          if (!boxes.length) {
            boxes = [createBox([])];
            activeId = boxes[0].id;
          } else if (!getActive()) {
            activeId = boxes[0].id;
          }
        }
        if (mode === 'size' && next !== 'size') {
          resetSizeZoom();
        }
        mode = next;
        syncControls();
        sizeStage();
        drawNow();
        if (mode === 'text') textInput.focus();
        else if (mode === 'size') scheduleSizeEstimate(true);
      }

      function removeBox(id) {
        const idx = boxes.findIndex((b) => b.id === id);
        if (idx < 0) return;
        boxes.splice(idx, 1);
        if (activeId === id) {
          activeId = boxes.length ? boxes[Math.max(0, idx - 1)].id : null;
        }
        syncControls();
        drawNow();
      }

      function selectBox(id, focusInput) {
        activeId = id;
        syncControls();
        drawNow();
        if (focusInput) {
          textInput.focus();
          try { textInput.setSelectionRange(textInput.value.length, textInput.value.length); } catch (_) {}
        }
      }

      function renderOverlayBoxes(rects) {
        latestRects.clear();
        for (const r of rects) latestRects.set(r.id, r);
        const existingById = new Map();
        for (const el of [...overlayBoxes.children]) existingById.set(el.dataset.boxId, el);
        const keep = new Set(rects.map((r) => r.id));
        for (const [id, el] of existingById) {
          if (!keep.has(id)) el.remove();
        }

        for (const rect of rects) {
          let el = existingById.get(rect.id);
          if (!el) {
            el = h('div', { className: 'meme-box', tabIndex: 0, 'aria-label': t('Meme text') });
            el.setAttribute('role', 'group');
            el.dataset.boxId = rect.id;

            const rmBtn = h('button', {
              className: 'meme-box-x',
              type: 'button',
              title: t('Remove text'),
              'aria-label': t('Remove text'),
            }, [icon('x')]);
            rmBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
            rmBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              removeBox(rect.id);
            });

            const makeWidthHandle = (side) => {
              const wh = h('button', {
                className: 'meme-box-width ' + (side === 'left' ? 'meme-box-w-l' : 'meme-box-w-r'),
                type: 'button',
                title: t('Resize width'),
                'aria-label': t('Resize width'),
              });
              wh.dataset.side = side;
              wh.addEventListener('pointerdown', (e) => {
                e.stopPropagation();
                e.preventDefault();
                const cur = boxes.find((b) => b.id === rect.id);
                if (!cur) return;
                activeId = cur.id;
                resizingWidthId = cur.id;
                syncControls();
                try { wh.setPointerCapture(e.pointerId); } catch (_) {}
                const startX = e.clientX;
                const startRect = latestRects.get(cur.id) || { left: cur.x - cur.w / 2, width: cur.w, padNorm: 0 };
                const padNorm = startRect.padNorm || 0;
                const anchorLeft = startRect.left;
                const anchorRight = startRect.left + startRect.width;
                const startVisW = startRect.width;
                const stageRect = stage.getBoundingClientRect();
                const onMove = (ev) => {
                  const dxNorm = (ev.clientX - startX) / Math.max(1, stageRect.width);
                  const minVisW = MIN_WIDTH + padNorm;
                  if (side === 'right') {
                    const maxVisW = Math.min(0.98, Math.max(minVisW, 1 - anchorLeft));
                    const visW = clamp(startVisW + dxNorm, minVisW, maxVisW);
                    cur.w = clamp(visW - padNorm, MIN_WIDTH, MAX_WIDTH);
                    const actualVisW = Math.min(maxVisW, cur.w + padNorm);
                    cur.x = clamp(anchorLeft + actualVisW / 2, MIN_BOX_X, MAX_BOX_X);
                  } else {
                    const maxVisW = Math.min(0.98, Math.max(minVisW, anchorRight));
                    const visW = clamp(startVisW - dxNorm, minVisW, maxVisW);
                    cur.w = clamp(visW - padNorm, MIN_WIDTH, MAX_WIDTH);
                    const actualVisW = Math.min(maxVisW, cur.w + padNorm);
                    cur.x = clamp(anchorRight - actualVisW / 2, MIN_BOX_X, MAX_BOX_X);
                  }
                  scheduleDraw();
                };
                const onUp = () => {
                  resizingWidthId = null;
                  wh.removeEventListener('pointermove', onMove);
                  wh.removeEventListener('pointerup', onUp);
                  wh.removeEventListener('pointercancel', onUp);
                  drawNow();
                  dragJustEnded = true;
                  setTimeout(() => { dragJustEnded = false; }, 0);
                };
                wh.addEventListener('pointermove', onMove);
                wh.addEventListener('pointerup', onUp);
                wh.addEventListener('pointercancel', onUp);
              });
              wh.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.stopPropagation();
                e.preventDefault();
                const cur = boxes.find((b) => b.id === rect.id);
                if (!cur) return;
                const r = latestRects.get(cur.id) || { left: cur.x - cur.w / 2, width: cur.w, padNorm: 0 };
                const padNorm = r.padNorm || 0;
                const delta = (e.key === 'ArrowRight' ? 0.04 : -0.04);
                const minVisW = MIN_WIDTH + padNorm;
                if (side === 'right') {
                  const anchorLeft = r.left;
                  const maxVisW = Math.min(0.98, Math.max(minVisW, 1 - anchorLeft));
                  const visW = clamp(r.width + delta, minVisW, maxVisW);
                  cur.w = clamp(visW - padNorm, MIN_WIDTH, MAX_WIDTH);
                  const actualVisW = Math.min(maxVisW, cur.w + padNorm);
                  cur.x = clamp(anchorLeft + actualVisW / 2, MIN_BOX_X, MAX_BOX_X);
                } else {
                  const anchorRight = r.left + r.width;
                  const maxVisW = Math.min(0.98, Math.max(minVisW, anchorRight));
                  const visW = clamp(r.width - delta, minVisW, maxVisW);
                  cur.w = clamp(visW - padNorm, MIN_WIDTH, MAX_WIDTH);
                  const actualVisW = Math.min(maxVisW, cur.w + padNorm);
                  cur.x = clamp(anchorRight - actualVisW / 2, MIN_BOX_X, MAX_BOX_X);
                }
                drawNow();
              });
              return wh;
            };
            const leftWidthHandle = makeWidthHandle('left');
            const rightWidthHandle = makeWidthHandle('right');

            const scaleHandle = h('button', {
              className: 'meme-box-scale',
              type: 'button',
              title: t('Resize text'),
              'aria-label': t('Resize text'),
            });
            scaleHandle.addEventListener('pointerdown', (e) => {
              e.stopPropagation();
              e.preventDefault();
              const cur = boxes.find((b) => b.id === rect.id);
              if (!cur) return;
              activeId = cur.id;
              syncControls();
              try { scaleHandle.setPointerCapture(e.pointerId); } catch (_) {}
              const startX = e.clientX;
              const startY = e.clientY;
              const startSize = cur.size;
              const stageRect = stage.getBoundingClientRect();
              const refDim = Math.max(120, Math.min(stageRect.width, stageRect.height));
              const onMove = (ev) => {
                const dx = ev.clientX - startX;
                const dy = ev.clientY - startY;
                const delta = (dx * 0.55 + dy * 0.85) / refDim;
                cur.size = clamp(startSize + delta * 0.35, MIN_SIZE, MAX_SIZE);
                syncControls();
                scheduleDraw();
              };
              const onUp = () => {
                scaleHandle.removeEventListener('pointermove', onMove);
                scaleHandle.removeEventListener('pointerup', onUp);
                scaleHandle.removeEventListener('pointercancel', onUp);
                drawNow();
                dragJustEnded = true;
                setTimeout(() => { dragJustEnded = false; }, 0);
              };
              scaleHandle.addEventListener('pointermove', onMove);
              scaleHandle.addEventListener('pointerup', onUp);
              scaleHandle.addEventListener('pointercancel', onUp);
            });

            el.addEventListener('pointerdown', (e) => {
              if (e.target.closest('button')) return;
              e.preventDefault();
              const cur = boxes.find((b) => b.id === rect.id);
              if (!cur) return;
              const wasActive = activeId === cur.id;
              activeId = cur.id;
              syncControls();
              drawNow();
              try { el.setPointerCapture(e.pointerId); } catch (_) {}
              el.classList.add('is-dragging');
              const startX = e.clientX;
              const startY = e.clientY;
              const startRect = latestRects.get(cur.id);
              const origX = startRect ? clamp(startRect.left + startRect.width / 2, MIN_BOX_X, MAX_BOX_X) : cur.x;
              const origY = startRect ? clamp(startRect.top + startRect.height / 2, MIN_BOX_Y, MAX_BOX_Y) : cur.y;
              let moved = false;
              const stageRect = stage.getBoundingClientRect();
              const onMove = (ev) => {
                const dx = ev.clientX - startX;
                const dy = ev.clientY - startY;
                if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
                if (!moved) return;
                const rawX = origX + dx / Math.max(1, stageRect.width);
                const rawY = origY + dy / Math.max(1, stageRect.height);
                const snapped = snapBoxPosition(rawX, rawY, {
                  stageWidth: stageRect.width,
                  stageHeight: stageRect.height,
                  disabled: !!ev.altKey,
                });
                cur.x = snapped.x;
                cur.y = snapped.y;
                updateGuides(!ev.altKey, snapped.guideX, snapped.guideY);
                scheduleDraw();
              };
              const onUp = () => {
                el.classList.remove('is-dragging');
                hideGuides();
                el.removeEventListener('pointermove', onMove);
                el.removeEventListener('pointerup', onUp);
                el.removeEventListener('pointercancel', onUp);
                if (moved) {
                  drawNow();
                  const endRect = latestRects.get(cur.id);
                  if (endRect) {
                    cur.x = clamp(endRect.left + endRect.width / 2, MIN_BOX_X, MAX_BOX_X);
                    cur.y = clamp(endRect.top + endRect.height / 2, MIN_BOX_Y, MAX_BOX_Y);
                  }
                  dragJustEnded = true;
                  setTimeout(() => { dragJustEnded = false; }, 0);
                } else if (wasActive || !cur.text) {
                  textInput.focus();
                }
              };
              el.addEventListener('pointermove', onMove);
              el.addEventListener('pointerup', onUp);
              el.addEventListener('pointercancel', onUp);
            });

            el.addEventListener('dblclick', () => selectBox(rect.id, true));
            el.addEventListener('keydown', (e) => {
              const cur = boxes.find((b) => b.id === rect.id);
              if (!cur) return;
              const step = e.shiftKey ? 0.04 : 0.01;
              const r = latestRects.get(cur.id);
              const baseX = r ? clamp(r.left + r.width / 2, MIN_BOX_X, MAX_BOX_X) : cur.x;
              const baseY = r ? clamp(r.top + r.height / 2, MIN_BOX_Y, MAX_BOX_Y) : cur.y;
              if (e.key === 'ArrowLeft') { e.preventDefault(); cur.x = clamp(baseX - step, MIN_BOX_X, MAX_BOX_X); scheduleDraw(); }
              else if (e.key === 'ArrowRight') { e.preventDefault(); cur.x = clamp(baseX + step, MIN_BOX_X, MAX_BOX_X); scheduleDraw(); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); cur.y = clamp(baseY - step, MIN_BOX_Y, MAX_BOX_Y); scheduleDraw(); }
              else if (e.key === 'ArrowDown') { e.preventDefault(); cur.y = clamp(baseY + step, MIN_BOX_Y, MAX_BOX_Y); scheduleDraw(); }
              else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeBox(cur.id); }
              else if (e.key === 'Enter') { e.preventDefault(); selectBox(cur.id, true); }
            });

            el.append(leftWidthHandle, rightWidthHandle, rmBtn, scaleHandle);
            overlayBoxes.append(el);
          }
          el.classList.toggle('is-active', rect.id === activeId);
          el.style.left = (rect.left * 100).toFixed(3) + '%';
          el.style.top = (rect.top * 100).toFixed(3) + '%';
          el.style.width = (rect.width * 100).toFixed(3) + '%';
          el.style.height = (rect.height * 100).toFixed(3) + '%';
          // When a box's bottom padding overhangs past the bottom of the frame, keep the
          // corner scale handle anchored on the frame's bottom edge so stageOuter's overflow
          // clip never hides it.
          const scaleEl = el.querySelector('.meme-box-scale');
          if (scaleEl) {
            const overhang = rect.top + rect.height - 1;
            scaleEl.style.bottom = overhang > 0 && rect.height > 0
              ? `calc(${((overhang / rect.height) * 100).toFixed(3)}% - 8px)`
              : '';
          }
        }
      }

      function renderCropOverlay() {
        const c = currentCropNorm();
        const valid = currentCropValidation().ok;
        cropFrame.classList.toggle('is-invalid', !valid);
        cropFrame.style.left = (c.x * 100).toFixed(3) + '%';
        cropFrame.style.top = (c.y * 100).toFixed(3) + '%';
        cropFrame.style.width = (c.w * 100).toFixed(3) + '%';
        cropFrame.style.height = (c.h * 100).toFixed(3) + '%';
      }

      function drawCropStage(ctx) {
        const surf = getRotatedSurface();
        const cw = canvas.width;
        const ch = canvas.height;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(surf, 0, 0, cw, ch);
        if (adjust) applyAdjustFilterToCanvas(ctx, cw, ch, adjust);

        const c = currentCropNorm();
        const fx = Math.round(c.x * cw);
        const fy = Math.round(c.y * ch);
        const fw = Math.max(1, Math.round(c.w * cw));
        const fh = Math.max(1, Math.round(c.h * ch));

        // Dim outside the crop frame
        ctx.save();
        ctx.fillStyle = 'rgba(0, 0, 0, 0.56)';
        ctx.beginPath();
        ctx.rect(0, 0, cw, ch);
        ctx.rect(fx, fy, fw, fh);
        ctx.fill('evenodd');

        // Subtle rule-of-thirds guides inside the crop frame
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.lineWidth = Math.max(1, Math.round(cw / stageCssW));
        ctx.beginPath();
        ctx.moveTo(fx + fw / 3, fy); ctx.lineTo(fx + fw / 3, fy + fh);
        ctx.moveTo(fx + (2 * fw) / 3, fy); ctx.lineTo(fx + (2 * fw) / 3, fy + fh);
        ctx.moveTo(fx, fy + fh / 3); ctx.lineTo(fx + fw, fy + fh / 3);
        ctx.moveTo(fx, fy + (2 * fh) / 3); ctx.lineTo(fx + fw, fy + (2 * fh) / 3);
        ctx.stroke();
        ctx.restore();

        renderCropOverlay();
      }

      function drawTextStage(ctx) {
        const surf = getRotatedSurface();
        const cropRect = currentCropRect();
        const out = resolveOutputDimensions(cropRect.sw, cropRect.sh, output, exportMaxEdge);
        const cw = canvas.width;
        const ch = canvas.height;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(surf, cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh, 0, 0, cw, ch);
        if (adjust) applyAdjustFilterToCanvas(ctx, cw, ch, adjust);

        // Draw captions in true export coordinates (out.width x out.height) scaled
        // onto the preview canvas so line breaks and stroke weight match export 1:1.
        ctx.save();
        ctx.setTransform(cw / out.width, 0, 0, ch / out.height, 0, 0);
        const rects = drawMeme(ctx, null, out.width, out.height, boxes, {
          showPlaceholders: mode === 'text',
          placeholderText: placeholderLabel,
          skipClear: true,
          wrapBoundsId: resizingWidthId,
        });
        ctx.restore();
        if (mode === 'text') renderOverlayBoxes(rects);
      }

      function drawSizeStage(ctx) {
        const cropRect = currentCropRect();
        const out = resolveOutputDimensions(cropRect.sw, cropRect.sh, output, exportMaxEdge);
        const key = currentEstimateKey();
        const cw = canvas.width;
        const ch = canvas.height;

        let src = null;
        let srcW = out.width;
        let srcH = out.height;

        if (previewEncoded && previewEncoded.key === key) {
          if (previewEncoded.bitmap) {
            src = previewEncoded.bitmap;
            srcW = src.width;
            srcH = src.height;
          } else if (previewEncoded.gif && previewEncoded.gif.frames.length) {
            const g = previewEncoded.gif;
            const fi = gifFrameIdx % g.frames.length;
            if (!previewEncoded.gifCanvas || previewEncoded.gifCanvas.width !== g.width || previewEncoded.gifCanvas.height !== g.height) {
              previewEncoded.gifCanvas = makeSurface(g.width, g.height, false);
              previewEncoded.gifCtx = previewEncoded.gifCanvas.getContext('2d');
              previewEncoded.gifRenderedIdx = -1;
            }
            if (previewEncoded.gifRenderedIdx !== fi) {
              previewEncoded.gifCtx.putImageData(new ImageData(g.frames[fi].rgba, g.width, g.height), 0, 0);
              previewEncoded.gifRenderedIdx = fi;
            }
            src = previewEncoded.gifCanvas;
            srcW = g.width;
            srcH = g.height;
          }
        }

        if (!src) {
          // While the debounced encode is still running, render at the exact target
          // output dimensions so downscale sharpness is immediately visible when zoomed.
          if (!sizeFallbackCanvas || sizeFallbackCanvas.width !== out.width || sizeFallbackCanvas.height !== out.height) {
            sizeFallbackCanvas = makeSurface(out.width, out.height, false);
            sizeFallbackCtx = sizeFallbackCanvas.getContext('2d');
          }
          const surf = getRotatedSurface();
          sizeFallbackCtx.setTransform(1, 0, 0, 1, 0, 0);
          sizeFallbackCtx.clearRect(0, 0, out.width, out.height);
          if (!isAnimatedGif && currentEffectiveFormat() === 'image/jpeg' && sourceHasAlpha) {
            sizeFallbackCtx.fillStyle = '#ffffff';
            sizeFallbackCtx.fillRect(0, 0, out.width, out.height);
          }
          sizeFallbackCtx.drawImage(surf, cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh, 0, 0, out.width, out.height);
          if (adjust) applyAdjustFilterToCanvas(sizeFallbackCtx, out.width, out.height, adjust);
          drawMeme(sizeFallbackCtx, null, out.width, out.height, boxes, {
            showPlaceholders: false,
            skipClear: true,
          });
          src = sizeFallbackCanvas;
          srcW = out.width;
          srcH = out.height;
        }

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const fit = computeArtboardFit(cw, ch, srcW, srcH, 10 * dpr);
        const vp = clampZoomViewport(sizeZoom, sizePanX, sizePanY, fit);
        sizeZoom = vp.zoom;
        sizePanX = vp.panX;
        sizePanY = vp.panY;

        const dispW = srcW * fit.fitScale * vp.zoom;
        const dispH = srcH * fit.fitScale * vp.zoom;
        const dx = cw / 2 - vp.panX * dispW;
        const dy = ch / 2 - vp.panY * dispH;

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, cw, ch);

        const destL = Math.max(0, dx);
        const destT = Math.max(0, dy);
        const destR = Math.min(cw, dx + dispW);
        const destB = Math.min(ch, dy + dispH);
        if (destR > destL && destB > destT) {
          const sx = ((destL - dx) / dispW) * srcW;
          const sy = ((destT - dy) / dispH) * srcH;
          const sw = ((destR - destL) / dispW) * srcW;
          const sh = ((destB - destT) / dispH) * srcH;
          // Once magnified >= 2x past native output pixels, show crisp pixel edges so
          // compression blocks and downscale detail are unmistakably visible.
          const smooth = (fit.fitScale * vp.zoom) < 2;
          ctx.imageSmoothingEnabled = smooth;
          if (smooth && 'imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(src, sx, sy, sw, sh, destL, destT, destR - destL, destB - destT);
          // Subtle frame edge only while the image does not fill the entire artboard.
          if (dx > 0.5 || dy > 0.5 || dx + dispW < cw - 0.5 || dy + dispH < ch - 0.5) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
            ctx.lineWidth = Math.max(1, dpr);
            ctx.strokeRect(
              destL + 0.5,
              destT + 0.5,
              Math.max(0, destR - destL - 1),
              Math.max(0, destB - destT - 1)
            );
          }
        }
        ctx.restore();
      }

      function drawNow() {
        if (closed) return;
        const ctx = canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d');
        if (!ctx) return;
        if (mode === 'crop') drawCropStage(ctx);
        else if (mode === 'size') drawSizeStage(ctx);
        else drawTextStage(ctx);
      }

      function scheduleDraw() {
        if (closed || rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          if (!closed) drawNow();
        });
      }

      // ---- Crop drag & corner resize interactions ----
      function activePresetRatio() {
        const p = ALL_CROP_PRESETS.find((x) => x.id === activePreset);
        return p ? p.ratio : null;
      }

      cropFrame.addEventListener('pointerdown', (e) => {
        const handle = e.target.closest('.meme-crop-handle');
        e.preventDefault();
        e.stopPropagation();
        autoCropNotice = false;
        const rot = rotatedDimensions(baseW, baseH, rotate);
        const minW = Math.min(1, MIN_DIM / rot.width);
        const minH = Math.min(1, MIN_DIM / rot.height);
        const startC = currentCropNorm();
        const startX = e.clientX;
        const startY = e.clientY;
        const stageRect = stage.getBoundingClientRect();
        const targetEl = handle || cropFrame;
        try { targetEl.setPointerCapture(e.pointerId); } catch (_) {}

        if (!handle) {
          cropFrame.classList.add('is-dragging');
          const onMove = (ev) => {
            const dx = (ev.clientX - startX) / Math.max(1, stageRect.width);
            const dy = (ev.clientY - startY) / Math.max(1, stageRect.height);
            crop = normalizeCrop({
              x: clamp(startC.x + dx, 0, Math.max(0, 1 - startC.w)),
              y: clamp(startC.y + dy, 0, Math.max(0, 1 - startC.h)),
              w: startC.w,
              h: startC.h,
            });
            syncControls();
            scheduleDraw();
          };
          const onUp = () => {
            cropFrame.classList.remove('is-dragging');
            targetEl.removeEventListener('pointermove', onMove);
            targetEl.removeEventListener('pointerup', onUp);
            targetEl.removeEventListener('pointercancel', onUp);
            drawNow();
            dragJustEnded = true;
            setTimeout(() => { dragJustEnded = false; }, 0);
          };
          targetEl.addEventListener('pointermove', onMove);
          targetEl.addEventListener('pointerup', onUp);
          targetEl.addEventListener('pointercancel', onUp);
          return;
        }

        const dir = handle.dataset.dir;
        const lockedRatio = activePresetRatio();
        const onMove = (ev) => {
          const dx = (ev.clientX - startX) / Math.max(1, stageRect.width);
          const dy = (ev.clientY - startY) / Math.max(1, stageRect.height);
          let left = startC.x;
          let top = startC.y;
          let right = startC.x + startC.w;
          let bottom = startC.y + startC.h;

          if (dir.includes('w')) left = clamp(startC.x + dx, 0, right - minW);
          if (dir.includes('e')) right = clamp(startC.x + startC.w + dx, left + minW, 1);
          if (dir.includes('n')) top = clamp(startC.y + dy, 0, bottom - minH);
          if (dir.includes('s')) bottom = clamp(startC.y + startC.h + dy, top + minH, 1);

          if (lockedRatio) {
            // Preserve pixel aspect ratio (wPx / hPx = lockedRatio) anchored on the opposite corner.
            const anchorRight = dir.includes('w');
            const anchorBottom = dir.includes('n');
            const maxW = anchorRight ? right : (1 - left);
            const maxH = anchorBottom ? bottom : (1 - top);
            let wPx = (right - left) * rot.width;
            let hPx = wPx / lockedRatio;
            if (hPx > maxH * rot.height) {
              hPx = maxH * rot.height;
              wPx = hPx * lockedRatio;
            }
            if (wPx > maxW * rot.width) {
              wPx = maxW * rot.width;
              hPx = wPx / lockedRatio;
            }
            if (wPx < MIN_DIM) {
              wPx = MIN_DIM;
              hPx = wPx / lockedRatio;
            }
            if (hPx < MIN_DIM) {
              hPx = MIN_DIM;
              wPx = hPx * lockedRatio;
            }
            const nw = Math.min(maxW, wPx / rot.width);
            const nh = Math.min(maxH, hPx / rot.height);
            if (anchorRight) left = right - nw; else right = left + nw;
            if (anchorBottom) top = bottom - nh; else bottom = top + nh;
          }

          crop = normalizeCrop({ x: left, y: top, w: right - left, h: bottom - top });
          syncControls();
          scheduleDraw();
        };
        const onUp = () => {
          targetEl.removeEventListener('pointermove', onMove);
          targetEl.removeEventListener('pointerup', onUp);
          targetEl.removeEventListener('pointercancel', onUp);
          drawNow();
          dragJustEnded = true;
          setTimeout(() => { dragJustEnded = false; }, 0);
        };
        targetEl.addEventListener('pointermove', onMove);
        targetEl.addEventListener('pointerup', onUp);
        targetEl.addEventListener('pointercancel', onUp);
      });

      cropFrame.addEventListener('keydown', (e) => {
        const c = currentCropNorm();
        const step = e.shiftKey ? 0.04 : 0.01;
        let nx = c.x;
        let ny = c.y;
        if (e.key === 'ArrowLeft') { e.preventDefault(); nx = clamp(c.x - step, 0, Math.max(0, 1 - c.w)); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); nx = clamp(c.x + step, 0, Math.max(0, 1 - c.w)); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); ny = clamp(c.y - step, 0, Math.max(0, 1 - c.h)); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); ny = clamp(c.y + step, 0, Math.max(0, 1 - c.h)); }
        else return;
        crop = normalizeCrop({ x: nx, y: ny, w: c.w, h: c.h });
        syncControls();
        drawNow();
      });

      function rotateBy(delta) {
        rotate = normalizeRotate(rotate + delta);
        crop = rotateCropRect(crop, delta);
        autoCropNotice = false;
        // If rotated into an uncropped out-of-ratio state, keep crop valid.
        const rot = rotatedDimensions(baseW, baseH, rotate);
        if (!crop && !validateDimensions(rot.width, rot.height).ok) {
          crop = autoCropForRatio(rot.width, rot.height);
        }
        if (activePreset !== 'free') {
          const curRatio = activePresetRatio();
          const wantRatio = curRatio && Math.abs(delta) % 180 !== 0 ? 1 / curRatio : curRatio;
          const match = wantRatio
            ? ALL_CROP_PRESETS.find((p) => p.ratio && Math.abs(p.ratio - wantRatio) < 0.002 && canFitCropPreset(rot.width, rot.height, p.ratio))
            : null;
          activePreset = match ? match.id : 'free';
        }
        syncControls();
        sizeStage();
        drawNow();
        if (mode === 'size') scheduleSizeEstimate(false);
      }

      rotLeftBtn.addEventListener('click', () => rotateBy(-90));
      rotRightBtn.addEventListener('click', () => rotateBy(90));
      resetCropBtn.addEventListener('click', () => {
        rotate = 0;
        activePreset = 'free';
        const rot = rotatedDimensions(baseW, baseH, rotate);
        crop = autoCropForRatio(rot.width, rot.height);
        autoCropNotice = !!crop;
        syncControls();
        sizeStage();
        drawNow();
      });

      textTabBtn.addEventListener('click', () => setMode('text'));
      cropTabBtn.addEventListener('click', () => setMode('crop'));
      adjustTabBtn.addEventListener('click', () => setMode('adjust'));
      sizeTabBtn.addEventListener('click', () => setMode('size'));

      // ---- Photo adjust event wiring ----
      function applyAdjustPatch(patch, immediate) {
        const merged = Object.assign({}, adjust || {}, patch || {});
        adjust = normalizeAdjust(merged);
        syncControls();
        if (immediate) drawNow();
        else scheduleDraw();
      }

      for (const [key, ctrl] of adjustControls) {
        ctrl.input.addEventListener('input', () => {
          if (busy) return;
          const v = Math.round(clamp(Number(ctrl.input.value), ctrl.field.min, ctrl.field.max));
          applyAdjustPatch({ [key]: v }, false);
        });
        ctrl.input.addEventListener('change', () => {
          if (busy) return;
          const v = Math.round(clamp(Number(ctrl.input.value), ctrl.field.min, ctrl.field.max));
          applyAdjustPatch({ [key]: v }, true);
        });
        const resetOne = () => {
          if (busy) return;
          applyAdjustPatch({ [key]: ctrl.field.def }, true);
        };
        ctrl.input.addEventListener('dblclick', resetOne);
        ctrl.labelEl.addEventListener('dblclick', resetOne);
      }

      let preBwSaturation = 0;
      let lastSepiaTone = (adjust && typeof adjust.sepia === 'string' && SEPIA_TONE_SET.has(adjust.sepia))
        ? adjust.sepia
        : 'classic';

      bwQuickBtn.addEventListener('click', () => {
        if (bwQuickBtn.disabled) return;
        const curSat = (adjust && adjust.saturation != null) ? adjust.saturation : 0;
        const curSepia = !!(adjust && adjust.sepia);
        if (curSat === -100 && !curSepia) {
          applyAdjustPatch({ saturation: preBwSaturation }, true);
        } else {
          if (curSat !== -100) preBwSaturation = curSat;
          applyAdjustPatch({ saturation: -100, sepia: null, sepiaAmount: null }, true);
        }
      });

      sepiaQuickBtn.addEventListener('click', () => {
        if (sepiaQuickBtn.disabled) return;
        const curSepia = !!(adjust && adjust.sepia);
        if (curSepia) {
          applyAdjustPatch({ sepia: null, sepiaAmount: null }, true);
        } else {
          const curSat = (adjust && adjust.saturation != null) ? adjust.saturation : 0;
          const patch = { sepia: lastSepiaTone };
          if (curSat === -100) patch.saturation = preBwSaturation;
          applyAdjustPatch(patch, true);
        }
      });

      for (const [tid, btn] of sepiaToneBtns) {
        btn.addEventListener('click', () => {
          if (btn.disabled) return;
          lastSepiaTone = tid;
          const curSat = (adjust && adjust.saturation != null) ? adjust.saturation : 0;
          const patch = { sepia: tid };
          if (curSat === -100) patch.saturation = preBwSaturation;
          applyAdjustPatch(patch, true);
        });
      }

      sepiaAmtInput.addEventListener('input', () => {
        if (busy || !adjust || !adjust.sepia) return;
        const v = Math.round(clamp(Number(sepiaAmtInput.value), 0, 100));
        applyAdjustPatch({ sepiaAmount: v }, false);
      });
      sepiaAmtInput.addEventListener('change', () => {
        if (busy || !adjust || !adjust.sepia) return;
        const v = Math.round(clamp(Number(sepiaAmtInput.value), 0, 100));
        applyAdjustPatch({ sepiaAmount: v }, true);
      });
      const resetSepiaAmt = () => {
        if (busy || !adjust || !adjust.sepia) return;
        applyAdjustPatch({ sepiaAmount: 100 }, true);
      };
      sepiaAmtInput.addEventListener('dblclick', resetSepiaAmt);
      sepiaAmtLabel.addEventListener('dblclick', resetSepiaAmt);

      invertQuickBtn.addEventListener('click', () => {
        if (invertQuickBtn.disabled) return;
        const curInvert = !!(adjust && adjust.invert === true);
        applyAdjustPatch({ invert: !curInvert }, true);
      });

      resetAdjustBtn.addEventListener('click', () => {
        if (busy) return;
        preBwSaturation = 0;
        lastSepiaTone = 'classic';
        adjust = null;
        syncControls();
        drawNow();
      });

      // ---- Size & compression event wiring ----
      zoomBar.addEventListener('pointerdown', (e) => e.stopPropagation());
      zoomBar.addEventListener('dblclick', (e) => e.stopPropagation());
      zoomBar.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
      zoomOutBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (zoomOutBtn.disabled) return;
        setSizeZoom(stepZoomLevel(sizeZoom, -1));
      });
      zoomInBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (zoomInBtn.disabled) return;
        setSizeZoom(stepZoomLevel(sizeZoom, 1));
      });
      zoomResetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (zoomResetBtn.disabled) return;
        if (sizeZoom > MIN_SIZE_ZOOM + 0.001) setSizeZoom(MIN_SIZE_ZOOM);
        else setSizeZoom(2);
      });

      function stageFocusPoint(e) {
        const sr = stage.getBoundingClientRect();
        if (!(sr.width > 0 && sr.height > 0)) return { fx: 0.5, fy: 0.5 };
        return {
          fx: clamp((e.clientX - sr.left) / sr.width, 0, 1),
          fy: clamp((e.clientY - sr.top) / sr.height, 0, 1),
        };
      }

      stage.addEventListener('wheel', (e) => {
        if (mode !== 'size' || busy) return;
        e.preventDefault();
        const { fx, fy } = stageFocusPoint(e);
        const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25;
        setSizeZoom(sizeZoom * factor, fx, fy);
      }, { passive: false });

      stage.addEventListener('dblclick', (e) => {
        if (mode !== 'size' || busy) return;
        e.preventDefault();
        const { fx, fy } = stageFocusPoint(e);
        if (sizeZoom > MIN_SIZE_ZOOM + 0.001) setSizeZoom(MIN_SIZE_ZOOM);
        else setSizeZoom(3, fx, fy);
      });

      stage.addEventListener('pointerdown', (e) => {
        if (mode !== 'size' || busy || e.button !== 0) return;
        if (sizeZoom <= MIN_SIZE_ZOOM + 0.001) return;
        e.preventDefault();
        e.stopPropagation();
        try { stage.setPointerCapture(e.pointerId); } catch (_) {}
        stage.classList.add('is-panning');
        const startX = e.clientX;
        const startY = e.clientY;
        const startPanX = sizePanX;
        const startPanY = sizePanY;
        const sr = stage.getBoundingClientRect();
        const bounds = currentSizeArtboardFit();
        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const next = clampZoomViewport(
            sizeZoom,
            startPanX - (dx / Math.max(1, sr.width)) * (bounds.visW / sizeZoom),
            startPanY - (dy / Math.max(1, sr.height)) * (bounds.visH / sizeZoom),
            bounds
          );
          sizePanX = next.panX;
          sizePanY = next.panY;
          scheduleDraw();
        };
        const onUp = () => {
          stage.classList.remove('is-panning');
          stage.removeEventListener('pointermove', onMove);
          stage.removeEventListener('pointerup', onUp);
          stage.removeEventListener('pointercancel', onUp);
          drawNow();
          dragJustEnded = true;
          setTimeout(() => { dragJustEnded = false; }, 0);
        };
        stage.addEventListener('pointermove', onMove);
        stage.addEventListener('pointerup', onUp);
        stage.addEventListener('pointercancel', onUp);
      });

      function applyOutputPatch(patch, { resizePreview = false } = {}) {
        const merged = Object.assign({}, output || {}, patch || {});
        output = normalizeOutput(merged, { isGif: isAnimatedGif });
        syncControls();
        if (resizePreview) sizeStage();
        drawNow();
        scheduleSizeEstimate(false);
      }

      for (const b of sizePresetBtns) {
        b.addEventListener('click', () => {
          if (b.disabled) return;
          const raw = b.dataset.maxEdge;
          applyOutputPatch({ maxEdge: raw === 'original' ? null : Number(raw) }, { resizePreview: true });
        });
      }

      sizeDoubleBtn.addEventListener('click', () => {
        if (sizeDoubleBtn.disabled) return;
        const rect = currentCropRect();
        const edge = doubleEdge(rect.sw, rect.sh, exportMaxEdge);
        const on = sizeDoubleBtn.getAttribute('aria-pressed') === 'true';
        applyOutputPatch({ maxEdge: on || edge === null ? null : edge }, { resizePreview: true });
      });

      function commitDimensionInput(axis) {
        const rect = currentCropRect();
        const rawVal = Number(axis === 'w' ? sizeWInput.value : sizeHInput.value);
        if (!Number.isFinite(rawVal) || rawVal <= 0) {
          syncControls();
          return;
        }
        const nextEdge = axis === 'w'
          ? maxEdgeForWidth(rect.sw, rect.sh, rawVal, exportMaxEdge)
          : maxEdgeForHeight(rect.sw, rect.sh, rawVal, exportMaxEdge);
        applyOutputPatch({ maxEdge: nextEdge }, { resizePreview: true });
      }
      sizeWInput.addEventListener('change', () => commitDimensionInput('w'));
      sizeHInput.addEventListener('change', () => commitDimensionInput('h'));
      sizeWInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitDimensionInput('w'); sizeWInput.blur(); } });
      sizeHInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitDimensionInput('h'); sizeHInput.blur(); } });

      resetSizeBtn.addEventListener('click', () => {
        if (busy) return;
        output = null;
        syncControls();
        sizeStage();
        drawNow();
        scheduleSizeEstimate(true);
      });

      if (isAnimatedGif) {
        for (const b of gifColorBtns) {
          b.addEventListener('click', () => {
            if (b.disabled) return;
            const n = Number(b.dataset.colors);
            applyOutputPatch({ gifColors: n === 256 ? null : n });
          });
        }
        if (gifHalfFpsBtn) {
          gifHalfFpsBtn.addEventListener('click', () => {
            if (gifHalfFpsBtn.disabled) return;
            applyOutputPatch({ gifHalfFps: !(output && output.gifHalfFps) });
          });
        }
      } else {
        for (const b of formatBtns) {
          b.addEventListener('click', () => {
            if (b.disabled) return;
            const fmt = b.dataset.format;
            applyOutputPatch({ format: fmt === 'auto' ? null : fmt });
          });
        }
        if (qualityInput) {
          qualityInput.addEventListener('input', () => {
            const q = clamp(Number(qualityInput.value) / 100, MIN_QUALITY, MAX_QUALITY);
            const patch = { quality: q };
            // If Auto would output lossless PNG (transparent source), switch to WebP so
            // dragging Quality compresses immediately while keeping transparency.
            if (!(output && output.format) && sourceHasAlpha && currentEffectiveFormat() === 'image/png') {
              patch.format = 'image/webp';
            }
            applyOutputPatch(patch);
          });
        }
      }

      // ---- Text event wiring ----
      textInput.addEventListener('input', () => {
        const cur = getActive();
        if (!cur) return;
        cur.text = textInput.value;
        autoGrowInput();
        syncControls();
        scheduleDraw();
      });

      addBoxBtn.addEventListener('click', () => {
        if (boxes.length >= MAX_BOXES) return;
        const cur = getActive();
        const nb = createBox(boxes, cur ? { font: cur.font, ink: cur.ink, align: cur.align, caps: cur.caps, size: cur.size } : {});
        boxes.push(nb);
        selectBox(nb.id, true);
      });

      fontSelect.addEventListener('change', async () => {
        const cur = getActive();
        if (!cur) return;
        cur.font = fontFor(fontSelect.value).id;
        await ensureFontsLoaded([cur]);
        drawNow();
      });

      smallerBtn.addEventListener('click', () => {
        const cur = getActive();
        if (!cur) return;
        cur.size = clamp(cur.size - SIZE_STEP, MIN_SIZE, MAX_SIZE);
        syncControls();
        drawNow();
      });

      largerBtn.addEventListener('click', () => {
        const cur = getActive();
        if (!cur) return;
        cur.size = clamp(cur.size + SIZE_STEP, MIN_SIZE, MAX_SIZE);
        syncControls();
        drawNow();
      });

      capsBtn.addEventListener('click', () => {
        const cur = getActive();
        if (!cur) return;
        cur.caps = !cur.caps;
        syncControls();
        drawNow();
      });

      downloadBtn.addEventListener('click', async () => {
        if (busy || closed || !currentCropValidation().ok) return;
        errEl.textContent = '';
        busy = true;
        syncControls();
        try {
          const state = serializeMemeState(boxes, { rotate, crop, adjust, output });
          const rendered = await renderMemeBlob(sourceBlob, state, {
            mimeHint: sourceMime,
            decodedGif: isAnimatedGif ? decodedGif : null,
            decodedBitmap: isAnimatedGif ? null : imgBmp,
          });
          if (closed) return;
          const url = URL.createObjectURL(rendered.blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = downloadFileName(sourceName, rendered.mime, hasCaptionText(boxes));
          document.body.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 4000);
        } catch (e) {
          if (closed) return;
          errEl.textContent = e && e.message ? e.message : t('Could not render the meme image.');
        } finally {
          if (!closed) {
            busy = false;
            syncControls();
          }
        }
      });

      resetBtn.addEventListener('click', async () => {
        if (busy || closed) return;
        errEl.textContent = '';
        busy = true;
        syncControls();
        try {
          if (typeof onReset === 'function') await onReset();
          if (closed) return;
          cleanup({ action: 'reset' });
        } catch (e) {
          if (closed) return;
          errEl.textContent = e && e.message ? e.message : t('Could not reset the image.');
          busy = false;
          syncControls();
        }
      });

      applyBtn.addEventListener('click', async () => {
        if (busy || closed || !currentCropValidation().ok) return;
        errEl.textContent = '';
        const state = serializeMemeState(boxes, { rotate, crop, adjust, output });
        if (!hasMemeEdits(state)) {
          if (hadExistingMeme) {
            busy = true;
            syncControls();
            try {
              if (typeof onReset === 'function') await onReset();
              if (closed) return;
              cleanup({ action: 'reset' });
            } catch (e) {
              if (closed) return;
              errEl.textContent = e && e.message ? e.message : t('Could not reset the image.');
              busy = false;
              syncControls();
            }
          }
          return;
        }
        busy = true;
        syncControls();
        try {
          const rendered = await renderMemeBlob(sourceBlob, state, {
            mimeHint: sourceMime,
            decodedGif: isAnimatedGif ? decodedGif : null,
            decodedBitmap: isAnimatedGif ? null : imgBmp,
          });
          if (closed) return;
          if (typeof onApply === 'function') {
            await onApply({ ...rendered, meme: state });
          }
          if (closed) return;
          cleanup({ action: 'apply', ...rendered, meme: state });
        } catch (e) {
          if (closed) return;
          errEl.textContent = e && e.message ? e.message : t('Could not render the meme image.');
          busy = false;
          syncControls();
        }
      });

      function onKeyDown(e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) cleanup({ action: 'cancel' });
          return;
        }
        if (e.key === 'Tab') {
          const focusables = getFocusable(card);
          if (!focusables.length) {
            e.preventDefault();
            card.focus();
            return;
          }
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement;
          if (!card.contains(active)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
            return;
          }
          if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
          }
          return;
        }
        if (mode !== 'size' || busy) return;
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          setSizeZoom(stepZoomLevel(sizeZoom, 1));
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          setSizeZoom(stepZoomLevel(sizeZoom, -1));
        } else if (e.key === '0') {
          e.preventDefault();
          setSizeZoom(MIN_SIZE_ZOOM);
        } else if (sizeZoom > MIN_SIZE_ZOOM + 0.001) {
          const bounds = currentSizeArtboardFit();
          const frac = e.shiftKey ? 0.3 : 0.14;
          const stepX = frac * (bounds.visW / sizeZoom);
          const stepY = frac * (bounds.visH / sizeZoom);
          let dx = 0;
          let dy = 0;
          if (e.key === 'ArrowLeft') dx = -stepX;
          else if (e.key === 'ArrowRight') dx = stepX;
          else if (e.key === 'ArrowUp') dy = -stepY;
          else if (e.key === 'ArrowDown') dy = stepY;
          else return;
          e.preventDefault();
          const next = clampZoomViewport(sizeZoom, sizePanX + dx, sizePanY + dy, bounds);
          sizePanX = next.panX;
          sizePanY = next.panY;
          drawNow();
        }
      }

      function onFocusIn(e) {
        if (closed) return;
        if (e.target instanceof Node && !card.contains(e.target)) {
          const focusables = getFocusable(card);
          (focusables[0] || card).focus();
        }
      }

      function onResize() {
        sizeStage();
        drawNow();
      }

      function scheduleNextGifFrame() {
        if (gifAnimTimer) {
          clearTimeout(gifAnimTimer);
          gifAnimTimer = null;
        }
        if (closed || !isAnimatedGif) return;
        const activeGif = (mode === 'size' && previewEncoded && previewEncoded.gif && previewEncoded.key === currentEstimateKey() && previewEncoded.gif.frames.length)
          ? previewEncoded.gif
          : decodedGif;
        const frames = activeGif.frames;
        const delay = Math.max(20, Number(frames[gifFrameIdx % frames.length].delayMs) || 100);
        gifAnimTimer = setTimeout(() => {
          gifAnimTimer = null;
          if (closed) return;
          if (!busy) {
            gifFrameIdx = (gifFrameIdx + 1) % frames.length;
            drawNow();
          }
          scheduleNextGifFrame();
        }, delay);
      }

      function clearDismissGuardNotice() {
        if (dismissGuardTimer) {
          clearTimeout(dismissGuardTimer);
          dismissGuardTimer = null;
        }
        if (dismissGuardNotice) {
          dismissGuardNotice = false;
          if (!closed) syncControls();
        }
      }

      function showDismissGuardNotice() {
        dismissGuardNotice = true;
        if (dismissGuardTimer) clearTimeout(dismissGuardTimer);
        dismissGuardTimer = setTimeout(() => {
          dismissGuardTimer = null;
          if (closed) return;
          dismissGuardNotice = false;
          syncControls();
        }, 4000);
        syncControls();
      }

      const forceClose = () => cleanup({ action: 'cancel' });
      activeClosers.add(forceClose);

      function cleanup(result) {
        if (closed) return;
        closed = true;
        activeClosers.delete(forceClose);
        estimateSeq++;
        if (estimateTimer) {
          clearTimeout(estimateTimer);
          estimateTimer = null;
        }
        clearPreviewEncoded();
        if (gifAnimTimer) {
          clearTimeout(gifAnimTimer);
          gifAnimTimer = null;
        }
        if (dismissGuardTimer) {
          clearTimeout(dismissGuardTimer);
          dismissGuardTimer = null;
        }
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('focusin', onFocusIn, true);
        window.removeEventListener('resize', onResize);
        backdrop.remove();
        if (imgBmp && typeof imgBmp.close === 'function') imgBmp.close();
        if (priorFocus && typeof priorFocus.focus === 'function' && document.contains(priorFocus)) {
          try { priorFocus.focus(); } catch (_) {}
        }
        resolve(result);
      }

      let pointerDownInsideCard = false;
      closeBtn.addEventListener('click', () => { if (!busy) cleanup({ action: 'cancel' }); });
      cancelBtn.addEventListener('click', () => { if (!busy) cleanup({ action: 'cancel' }); });
      card.addEventListener('pointerdown', clearDismissGuardNotice);
      card.addEventListener('input', clearDismissGuardNotice);
      backdrop.addEventListener('pointerdown', (e) => {
        pointerDownInsideCard = e.target !== backdrop;
      });
      backdrop.addEventListener('click', (e) => {
        const startedInside = pointerDownInsideCard;
        pointerDownInsideCard = false;
        if (e.target !== backdrop || busy || dragJustEnded || startedInside) return;
        // Clicking the dim space beside Memeify must never wipe out unapplied text,
        // box edits, crop, rotation, or size/compression — keep the user's place and point at Apply/Cancel.
        if (hasUnsavedChanges({ boxes, rotate, crop, adjust, output }, baselineState)) {
          showDismissGuardNotice();
          return;
        }
        cleanup({ action: 'cancel' });
      });
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('focusin', onFocusIn, true);
      window.addEventListener('resize', onResize);

      // Initial paint (async font warmup right after so first frame renders immediately)
      syncControls();
      sizeStage();
      drawNow();
      if (isAnimatedGif) scheduleNextGifFrame();
      ensureFontsLoaded(boxes).then(() => { if (!closed) drawNow(); });
      if (mode === 'text') textInput.focus();
      else if (mode === 'crop') cropFrame.focus();
      else if (mode === 'size') {
        scheduleSizeEstimate(true);
        card.focus();
      } else {
        card.focus();
      }
    });
  }

  const api = {
    MEME_FONTS,
    MEME_INKS,
    MEME_ALIGNS,
    CROP_PRESETS,
    MORE_CROP_PRESETS,
    SPAWN_SPOTS,
    SNAP_GUIDES_X,
    SNAP_GUIDES_Y,
    SNAP_THRESHOLD_PX,
    DEFAULT_WIDTH,
    MIN_WIDTH,
    MAX_WIDTH,
    MIN_SIZE,
    MAX_SIZE,
    MIN_BOX_X,
    MAX_BOX_X,
    MIN_BOX_Y,
    MAX_BOX_Y,
    MAX_BOXES,
    MIN_DIM,
    MAX_RATIO,
    MAX_EXPORT_EDGE,
    MAX_GIF_EXPORT_EDGE,
    MAX_GIF_FRAMES,
    DEFAULT_QUALITY,
    MIN_QUALITY,
    MAX_QUALITY,
    OUTPUT_FORMATS,
    SIZE_PRESETS,
    GIF_SIZE_PRESETS,
    GIF_COLOR_PRESETS,
    MIN_SIZE_ZOOM,
    MAX_SIZE_ZOOM,
    SIZE_ZOOM_STEPS,
    ADJUST_FIELDS,
    SEPIA_TONES,
    isMemeable,
    isGifBytes,
    decodeGif,
    encodeGif,
    normalizeRotate,
    rotatedDimensions,
    normalizeCrop,
    hasCrop,
    rotateCropRect,
    croppedPixelRect,
    exportDimensions,
    normalizeAdjust,
    hasAdjustEdits,
    applyAdjustFilter,
    normalizeOutput,
    hasOutputEdits,
    minAllowedMaxEdge,
    resolveOutputDimensions,
    doubleEdge,
    maxEdgeForWidth,
    maxEdgeForHeight,
    resolveStaticFormat,
    thinGifFrames,
    formatBytes,
    computeArtboardFit,
    clampZoomViewport,
    zoomViewportAt,
    stepZoomLevel,
    formatZoomLabel,
    validateDimensions,
    fitCropToRatio,
    canFitCropPreset,
    autoCropForRatio,
    normalizeAlign,
    createBox,
    clampBox,
    snapBoxPosition,
    hasCaptionText,
    hasMemeEdits,
    hasUnsavedChanges,
    serializeMemeState,
    deserializeBoxes,
    deserializeState,
    wrapLines,
    measureBoxLayout,
    drawMeme,
    renderMemeBlob,
    downloadFileName,
    open,
    close,
  };

  if (typeof window !== 'undefined') window.SidecarMemeify = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
