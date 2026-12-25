import fs from 'node:fs';
import path from 'node:path';

export const ATTACHMENT_UPLOAD_EXTS = ['.zip', '.pdf', '.md', '.txt', '.png', '.jpg', '.jpeg', '.webp'];

export function normalizeBaseNoSlash(base: string): string {
  const t = String(base || '').trim();
  if (!t || t === '/') return '';
  return '/' + t.replace(/^\/+|\/+$/g, '');
}

export function resolvePublicAssetRel(rawUrl: string, publicDir: string, base = '/'): string | null {
  if (typeof rawUrl !== 'string') return null;
  let u = rawUrl.trim();
  if (!u || u.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) {
    // 允许 /attachments/x.zip 这种站内绝对路径；//host 或协议开头视为外部或非本站相对路径
    if (u.startsWith('//')) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !u.startsWith('/')) return null;
  }
  u = u.split('#')[0].split('?')[0];
  if (!u || u.includes('\\') || u.includes('\0')) return null;
  try {
    u = decodeURIComponent(u);
  } catch {
    return null;
  }
  const baseNoSlash = normalizeBaseNoSlash(base);
  if (baseNoSlash && (u === baseNoSlash || u.startsWith(baseNoSlash + '/'))) {
    u = u.slice(baseNoSlash.length);
  }
  u = u.replace(/^\/+/, '');
  while (u.startsWith('../')) u = u.slice(3);
  u = u.replace(/^\.\//, '');
  if (!u) return null;

  const segments = u.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  const rel = segments.join('/');
  const rootAbs = path.resolve(publicDir);
  const abs = path.resolve(rootAbs, rel);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  try {
    if (!fs.statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return rel;
}

export function publicAssetHref(rel: string, base = '/'): string {
  const b = normalizeBaseNoSlash(base);
  const encoded = rel.split('/').map((s) => encodeURIComponent(s)).join('/');
  return `${b}/${encoded}`;
}

export function sanitizeUploadFileName(rawName: string): string {
  let s = String(rawName || '').replace(/\\/g, '/');
  s = s.slice(s.lastIndexOf('/') + 1);
  s = s.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim().replace(/^\.+/, '');
  const ext = path.extname(s).toLowerCase();
  const stemRaw = ext ? s.slice(0, -ext.length) : s;
  const stem = stemRaw.slice(0, 80).trim();
  const clean = stem ? `${stem}${ext}` : '';
  return clean;
}
