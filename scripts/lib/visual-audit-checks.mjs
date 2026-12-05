/**
 * In-browser checks for the release visual audit. Every exported `collect*` function is passed to
 * `page.evaluate` and therefore must be self-contained (no imports, no closure over module state).
 */

/**
 * Horizontal overflow + interactive controls that sit outside the viewport (or are clipped by an
 * `overflow: hidden` ancestor). Vertical position is deliberately ignored: the page scrolls vertically.
 * A control inside a horizontally scrollable ancestor (`overflow-x: auto|scroll`) is reachable and is skipped.
 */
export function collectLayoutMetrics() {
  const doc = document.documentElement;
  const vw = doc.clientWidth;
  const selector = 'button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=slider], [role=tab]';
  /** @type {{ desc: string, left: number, right: number, top: number, bottom: number, clippedBy?: string }[]} */
  const clipped = [];
  const describe = (/** @type {Element} */ el) => {
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${label ? ` "${label}"` : ''}`;
  };
  const visible = (/** @type {Element} */ el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    // <2px boxes are the visually-hidden (sr-only) pattern, e.g. the hidden file inputs: not a control a user sees.
    return r.width >= 2 && r.height >= 2;
  };
  for (const el of document.querySelectorAll(selector)) {
    if (!visible(el)) continue;
    // A hidden ancestor (display:none) means the control is not rendered; getBoundingClientRect already says so.
    const r = el.getBoundingClientRect();
    let outside = r.left < -1 || r.right > vw + 1;
    let clippedBy;
    // A position:fixed control is placed against the viewport, not clipped by an overflow ancestor (unless that
    // ancestor is its containing block, i.e. has a transform / filter / contain) — so only the viewport test above
    // applies. (The debug button and panel are fixed inside the overflow:hidden stage: not a defect.)
    const fixed = getComputedStyle(el).position === 'fixed';
    // Is it scrollable-into-reach, or cut off by an overflow:hidden box?
    for (let p = fixed ? null : el.parentElement; p && p !== document.body && p !== doc; p = p.parentElement) {
      const cs = getComputedStyle(p);
      // Everything below a fixed ancestor lives in the viewport's coordinate space, not in the clipping stage above it.
      if (cs.position === 'fixed') break;
      const ox = cs.overflowX;
      if (ox === 'auto' || ox === 'scroll') {
        if (outside) { outside = false; }
        break;
      }
      if (ox === 'hidden' || ox === 'clip') {
        const pr = p.getBoundingClientRect();
        if (pr.width > 0 && (r.left < pr.left - 1 || r.right > pr.right + 1)) {
          outside = true;
          clippedBy = describe(p);
        }
        break;
      }
    }
    if (outside) {
      /** @type {{ desc: string, left: number, right: number, top: number, bottom: number, clippedBy?: string }} */
      const entry = { desc: describe(el), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      if (clippedBy) entry.clippedBy = clippedBy;
      clipped.push(entry);
    }
  }
  // The widest elements, to name the cause of a horizontal scroll.
  /** @type {{ desc: string, right: number }[]} */
  const widest = [];
  if (Math.max(doc.scrollWidth, document.body.scrollWidth) > vw + 1) {
    for (const el of document.body.querySelectorAll('*')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1) widest.push({ desc: describe(el), right: Math.round(r.right) });
    }
    widest.sort((a, b) => b.right - a.right);
  }
  return {
    viewportWidth: vw,
    viewportHeight: doc.clientHeight,
    docScrollWidth: doc.scrollWidth,
    docClientWidth: vw,
    bodyScrollWidth: document.body.scrollWidth,
    docScrollHeight: doc.scrollHeight,
    clipped,
    widest: widest.slice(0, 6),
  };
}

/** Every canvas: CSS size, backing-store size, and the DPR it implies; plus the page's real DPR. */
export function collectCanvasInfo() {
  const dpr = window.devicePixelRatio;
  return {
    effectiveDpr: dpr,
    canvases: [...document.querySelectorAll('canvas')].map((c) => {
      const r = c.getBoundingClientRect();
      return {
        desc: c.getAttribute('data-shader-preview-source') === 'true' ? 'pattern(main)'
          : c.getAttribute('data-overlay-canvas') === 'true' ? 'pattern(overlay)'
          : c.getAttribute('aria-label') || c.className.toString().slice(0, 30) || 'canvas',
        cssW: Math.round(r.width * 10) / 10,
        cssH: Math.round(r.height * 10) / 10,
        backingW: c.width,
        backingH: c.height,
        impliedDprX: r.width > 0 ? Math.round((c.width / r.width) * 100) / 100 : null,
        visible: r.width > 0 && r.height > 0 && getComputedStyle(c).display !== 'none',
      };
    }),
  };
}

/**
 * Text contrast (WCAG ratio) for visible elements that own a text node. Skips elements whose effective
 * background is an image/gradient (not resolvable from CSS alone). Returns the worst offenders.
 */
export function collectContrastIssues() {
  /** @param {string} s @returns {[number, number, number, number] | null} */
  const parse = (s) => {
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = (m[1] ?? '').split(/[ ,/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some((n) => Number.isNaN(n))) return null;
    return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 1];
  };
  /** @param {number[]} c */
  const lum = (c) => {
    const f = (/** @type {number} */ v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0] ?? 0) + 0.7152 * f(c[1] ?? 0) + 0.0722 * f(c[2] ?? 0);
  };
  const blend = (/** @type {number[]} */ fg, /** @type {number[]} */ bg, /** @type {number} */ a) =>
    [0, 1, 2].map((i) => (fg[i] ?? 0) * a + (bg[i] ?? 0) * (1 - a));
  /** Walk up for the first opaque-ish background, compositing translucent ones. null = unresolvable. */
  const backdrop = (/** @type {Element} */ el) => {
    /** @type {number[][]} */
    const layers = [];
    let node = /** @type {Element | null} */ (el);
    while (node) {
      const cs = getComputedStyle(node);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor);
      if (c && (c[3] ?? 1) > 0) {
        layers.push(c);
        if ((c[3] ?? 1) >= 0.99) break;
      }
      node = node.parentElement;
    }
    let base = [255, 255, 255];
    if (!layers.length || (layers[layers.length - 1]?.[3] ?? 1) < 0.99) {
      const bodyBg = parse(getComputedStyle(document.body).backgroundColor);
      base = bodyBg && (bodyBg[3] ?? 1) > 0.5 ? bodyBg.slice(0, 3) : [14, 14, 14];
    }
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      if (l) base = blend(l, base, l[3] ?? 1);
    }
    return base;
  };
  /** @type {{ desc: string, text: string, ratio: number, fontPx: number }[]} */
  const out = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.nodeValue || '').trim();
    const el = n.parentElement;
    if (!text || !el || seen.has(el)) continue;
    seen.add(el);
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.closest('canvas, svg, script, style, [aria-hidden="true"], [disabled]')) continue;
    const fg = parse(cs.color);
    const bg = backdrop(el);
    if (!fg || !bg) continue;
    let op = 1;
    for (let p = /** @type {Element | null} */ (el); p; p = p.parentElement) op *= Number(getComputedStyle(p).opacity);
    const eff = blend(fg, bg, (fg[3] ?? 1) * op);
    const l1 = lum(eff);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    out.push({
      desc: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`,
      text: text.slice(0, 40),
      ratio: Math.round(ratio * 100) / 100,
      fontPx: parseFloat(cs.fontSize),
    });
  }
  out.sort((a, b) => a.ratio - b.ratio);
  return { sampled: out.length, worst: out.slice(0, 8) };
}

/**
 * Decode a PNG (base64) in the page and measure it: the fraction of pixels brighter than `lumaThreshold`.
 * Used to prove a WebGPU capture is not black without a PNG library in Node.
 * @param {{ b64: string, lumaThreshold: number }} arg
 */
export async function measurePng({ b64, lumaThreshold }) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const scale = Math.min(1, 512 / bmp.width);
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(bmp, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  let lit = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] ?? 0;
    const g = data[i + 1] ?? 0;
    const b = data[i + 2] ?? 0;
    sumR += r; sumG += g; sumB += b;
    if (r > lumaThreshold || g > lumaThreshold || b > lumaThreshold) lit++;
  }
  const n = w * h;
  // A coarse signature so two captures can be compared for "did anything animate".
  const grid = 16;
  const sig = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const x0 = Math.floor((gx * w) / grid);
      const y0 = Math.floor((gy * h) / grid);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / grid));
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / grid));
      let s = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = (y * w + x) * 4; s += (data[o] ?? 0) + (data[o + 1] ?? 0) + (data[o + 2] ?? 0); cnt++; }
      sig.push(Math.round(s / (cnt * 3)));
    }
  }
  return { width: bmp.width, height: bmp.height, litFraction: lit / n, mean: [sumR / n, sumG / n, sumB / n], sig };
}

/** Mean absolute difference between two `measurePng` signatures (0..255). */
export function signatureDelta(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

/**
 * Read the main pattern canvas back inside the page (`createImageBitmap(canvas)` after a frame — the same
 * mechanism the app's own presentation probe uses), without waiting on the compositor. Playwright's element
 * screenshot needs a fresh compositor frame, which a software-rendered bloom shader may not deliver for tens of
 * seconds; this returns in well under a second. Same measurements as `measurePng`, plus an optional JPEG thumbnail.
 * @param {{ lumaThreshold: number, thumb?: boolean }} arg
 */
export async function readCanvasInPage({ lumaThreshold, thumb = false }) {
  await new Promise((r) => requestAnimationFrame(() => r(true)));
  const canvas = document.querySelector('canvas[data-shader-preview-source="true"]');
  if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0) return null;
  const bmp = await createImageBitmap(canvas);
  const w = 256;
  const h = 256;
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(bmp, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  let lit = 0;
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i] ?? 0) > lumaThreshold || (data[i + 1] ?? 0) > lumaThreshold || (data[i + 2] ?? 0) > lumaThreshold) lit++;
  }
  const grid = 16;
  const sig = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const x0 = (gx * w) / grid;
      const y0 = (gy * h) / grid;
      const size = w / grid;
      let sum = 0;
      for (let y = y0; y < y0 + size; y++) for (let x = x0; x < x0 + size; x++) { const o = (y * w + x) * 4; sum += (data[o] ?? 0) + (data[o + 1] ?? 0) + (data[o + 2] ?? 0); }
      sig.push(Math.round(sum / (size * size * 3)));
    }
  }
  let jpegB64 = null;
  if (thumb) {
    const t = new OffscreenCanvas(512, 512);
    t.getContext('2d')?.drawImage(bmp, 0, 0, 512, 512);
    const blob = await t.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    jpegB64 = btoa(bin);
  }
  return { width: bmp.width, height: bmp.height, litFraction: lit / (w * h), sig, jpegB64 };
}
