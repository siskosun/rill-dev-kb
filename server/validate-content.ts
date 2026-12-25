import fs from 'node:fs';
import path from 'node:path';
import { loadCatalog, resolvePageSourceAbsPath } from '../scripts/portal-store.ts';
import { extractFirstHttpUrl, validateHttpUrl, validateSlug, upsertPageInCatalog, renderPageMarkdown, isVenusGroup } from '../theme/portal-shared.ts';
import { resolvePublicAssetRel } from '../scripts/public-assets.ts';

import { checkVenusRecords } from '../scripts/venus-records.ts';

function stripCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
}

function normalizeRouteTarget(rawTarget: string, basePath: string): string {
  let p = String(rawTarget || '').split('#')[0].split('?')[0].trim();
  if (p.startsWith('<') && p.endsWith('>')) p = p.slice(1, -1).trim();
  try {
    p = decodeURIComponent(p);
  } catch {
    // 保留原样继续比较
  }
  p = p.replace(/\\/g, '/');
  const b = basePath && basePath !== '/' ? '/' + basePath.replace(/^\/+|\/+$/g, '') : '';
  if (b && (p === b || p.startsWith(b + '/'))) p = p.slice(b.length);
  p = p.replace(/^\/+/, '');
  p = p.replace(/\.html$/i, '').replace(/\.md$/i, '');
  p = p.replace(/\/+$/, '');
  return p ? `/${p}` : '/';
}

export function validateSavePayloadForKb({ payload, repoRoot, basePath = '' }: { payload: Record<string, unknown> | null | undefined; repoRoot: string; basePath?: string }) {
  const errors: string[] = [];
  const warnings: string[] = [];
  let suggestedUrl: string | null = null;

  const kind = payload?.kind;
  if (!payload || (kind !== 'page' && kind !== 'link')) {
    errors.push(`保存类型 kind 必须为 page 或 link，当前为: ${String(kind)}`);
    return { ok: false, valid: false, errors, warnings, suggestedUrl };
  }

  const catalog = loadCatalog(repoRoot);
  const publicDir = path.join(repoRoot, 'docs', 'public');
  const groupId = String(payload.groupId || '').trim();
  const group = catalog.groups.find((g) => g.id === groupId || g.title === groupId);

  const title = String(payload.title || '').trim();
  if (!title) errors.push('标题不能为空');
  else if (title.length > 80) errors.push('标题长度不能超过 80 字符');

  if (kind === 'link') {
    if (!group) {
      errors.push(`找不到分组「${groupId || '(空)'}」`);
    }
    const rawUrl = String(payload.url || '').trim();
    try {
      validateHttpUrl(rawUrl);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      const found = extractFirstHttpUrl(rawUrl);
      if (found && found !== rawUrl) suggestedUrl = found;
    }
    return { ok: errors.length === 0, valid: errors.length === 0, errors, warnings, suggestedUrl };
  }

  if (!group) {
    errors.push(`找不到页面分组「${groupId || '(空)'}」，可先调用 GET 目录或查看现有分组`);
  } else if (!group.dir) {
    errors.push(`分组「${group.title}」是纯外部链接分组，不能放正文页面`);
  }

  const rawSlug = String(payload.slug || '').trim();
  try {
    validateSlug(rawSlug, '页面 slug');
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  const summary = String(payload.summary || '');
  if (summary.length > 200) errors.push('摘要长度不能超过 200 字符');

  const content = typeof payload.content === 'string' ? payload.content : '';
  if (!content.trim()) errors.push('页面正文内容不能为空');
  if (Buffer.byteLength(content, 'utf8') > 512 * 1024) errors.push('正文内容超过 512KB 上限');

  if (content.trim()) {
    const text = stripCode(content);
    const targets: string[] = [];
    const mdLinkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdLinkRe.exec(text))) targets.push(m[1]);
    const htmlLinkRe = /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
    while ((m = htmlLinkRe.exec(text))) targets.push(m[1]);

    const routeSet = new Set<string>(['/']);
    for (const g of catalog.groups) {
      for (const item of g.items) {
        if (item.type === 'page' && item.route) routeSet.add(item.route);
      }
    }
    routeSet.add('/admin');

    const badInternal: string[] = [];
    const badProtocol: string[] = [];
    for (const rawTarget of targets) {
      const target = String(rawTarget).trim();
      if (!target || target.startsWith('#')) continue;
      if (/^https?:\/\//i.test(target)) continue;
      if (/^javascript:/i.test(target) || /^data:/i.test(target)) {
        badProtocol.push(target);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        warnings.push(`正文链接使用非 http/https 协议（${target}），浏览器外部打开行为未校验`);
        continue;
      }
      const assetRel = resolvePublicAssetRel(target, publicDir, basePath || '/');
      if (assetRel) continue;
      const route = normalizeRouteTarget(target, basePath || '/');
      if (route === '/admin' || route === '/api' || route.startsWith('/api/')) continue;
      if (!routeSet.has(route)) badInternal.push(target);
    }

    for (const t of [...new Set(badProtocol)]) {
      errors.push(`正文链接包含不安全协议（如 javascript:/data:），已拒绝：${t}`);
    }
    for (const t of [...new Set(badInternal)]) {
      errors.push(`正文内部链接「${t}」找不到对应页面或附件。若是文件附件请先用上传接口上传；若是站内页面请核对路径或 slug。`);
    }
  }

  if (errors.length === 0 && ((group ? isVenusGroup(group) : false) || rawSlug.startsWith('venus-'))) {
    try {
      const { catalog: next, item } = upsertPageInCatalog(catalog, { groupId, slug: rawSlug, title, summary });
      errors.push(...checkVenusRecords(next, (entry) => entry.slug === item.slug
        ? renderPageMarkdown(item, content)
        : fs.readFileSync(resolvePageSourceAbsPath(repoRoot, entry.file), 'utf8')));
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { ok: errors.length === 0, valid: errors.length === 0, errors, warnings, suggestedUrl };
}
