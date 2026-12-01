export const uid = (prefix = '') =>
  prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function debounce(fn, ms) {
  let t, pending = null;
  const d = (...a) => { clearTimeout(t); pending = a; t = setTimeout(() => { const args = pending; pending = null; fn(...args); }, ms); };
  // Run now if a call is waiting; otherwise do nothing.
  d.flush = () => { clearTimeout(t); if (pending) { const args = pending; pending = null; return fn(...args); } };
  d.cancel = () => { clearTimeout(t); pending = null; };
  return d;
}

// ---------- Dates (UK style, partial dates allowed) ----------
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = n => String(n).padStart(2, '0');

function monthIndex(word) {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return -1;
  return MONTHS.findIndex(m => m.startsWith(w) || (w === 'sept' && m === 'september'));
}

function fixYear(y) {
  y = Number(y);
  if (y < 100) y += 1900; // "43" means 1943
  return y;
}

// Accepts "12/5/1943", "12.5.43", "12 May 1943", "May 12th 1943", "May 1943", "1943", "1943-05-12", "c. 1943"
// Returns { value: '1943-05-12' | '1943-05' | '1943', approx: bool } or null if it can't be read.
export function parseDate(input) {
  if (!input) return null;
  let s = String(input).trim().toLowerCase();
  let approx = false;
  if (/^(c\.?|circa|about|approx\.?|abt\.?|~)\s*/.test(s)) { approx = true; s = s.replace(/^(c\.?|circa|about|approx\.?|abt\.?|~)\s*/, ''); }
  if (s.endsWith('?')) { approx = true; s = s.slice(0, -1).trim(); }
  s = s.replace(/(\d+)(st|nd|rd|th)\b/g, '$1').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  let m;
  const ok = (y, mo, d) => {
    if (mo !== undefined && (mo < 1 || mo > 12)) return null;
    if (d !== undefined && (d < 1 || d > 31)) return null;
    if (y < 1800 || y > 2100) return null;
    return { value: d !== undefined ? `${y}-${pad(mo)}-${pad(d)}` : mo !== undefined ? `${y}-${pad(mo)}` : `${y}`, approx };
  };
  if ((m = s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/))) return ok(+m[1], +m[2], m[3] ? +m[3] : undefined);
  if ((m = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/))) return ok(fixYear(m[3]), +m[2], +m[1]); // UK: day first
  if ((m = s.match(/^(\d{1,2})[/.\-](\d{4})$/))) return ok(+m[2], +m[1]);
  if ((m = s.match(/^(\d{1,2}) ([a-z.]+) (\d{2,4})$/))) { const mo = monthIndex(m[2]); if (mo >= 0) return ok(fixYear(m[3]), mo + 1, +m[1]); }
  if ((m = s.match(/^([a-z.]+) (\d{1,2}) (\d{4})$/))) { const mo = monthIndex(m[1]); if (mo >= 0) return ok(+m[3], mo + 1, +m[2]); }
  if ((m = s.match(/^([a-z.]+) (\d{2,4})$/))) { const mo = monthIndex(m[1]); if (mo >= 0) return ok(fixYear(m[2]), mo + 1); }
  if ((m = s.match(/^(\d{4})$/))) return ok(+m[1]);
  return null;
}

export function formatDate(value, approx) {
  if (!value) return '';
  const [y, mo, d] = value.split('-').map(Number);
  const name = mo ? MONTHS[mo - 1][0].toUpperCase() + MONTHS[mo - 1].slice(1) : '';
  const out = d ? `${d} ${name} ${y}` : mo ? `${name} ${y}` : `${y}`;
  return (approx ? 'c. ' : '') + out;
}

// ---------- Images ----------
export async function loadBitmap(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* fall through */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}

// Draw the image scaled so its longest side is at most maxSide, applying a rotation in degrees.
export async function renderImage(blob, { maxSide = 2000, rotation = 0, type = 'image/jpeg', quality = 0.9 } = {}) {
  const bmp = await loadBitmap(blob);
  const w0 = bmp.width, h0 = bmp.height;
  const scale = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.round(w0 * scale), h = Math.round(h0 * scale);
  const r = ((rotation % 360) + 360) % 360;
  const canvas = document.createElement('canvas');
  canvas.width = r === 90 || r === 270 ? h : w;
  canvas.height = r === 90 || r === 270 ? w : h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((r * Math.PI) / 180);
  ctx.drawImage(bmp, -w / 2, -h / 2, w, h);
  if (bmp.close) bmp.close();
  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not process image'))), type, quality));
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// ---------- Files ----------
export function download(filename, data, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function toCsv(rows) {
  const cell = v => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // Leading BOM so Excel opens accented characters correctly
  return '﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n');
}

export function todayStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}
