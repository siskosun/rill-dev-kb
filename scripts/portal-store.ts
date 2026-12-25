import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractBodyForEditor,
  derivePortalFiles,
  findGroup,
  renderPageMarkdown,
  upsertLinkInCatalog,
  upsertPageInCatalog,
  type PortalCatalog,
  type PortalItem,
} from '../theme/portal-shared.ts';

import { checkVenusRecords } from './venus-records.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function catalogPath(root = projectRoot) {
  return path.join(root, 'portal', 'catalog.json');
}

export function loadCatalog(root = projectRoot): PortalCatalog {
  const text = fs.readFileSync(catalogPath(root), 'utf8');
  return JSON.parse(text) as PortalCatalog;
}

export function writeFileAtomic(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function serializeCatalog(catalog: PortalCatalog): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

export interface PlannedSaveFile {
  path: string;
  content: string;
}

export interface SavePlan {
  noop: boolean;
  kind: 'page' | 'link';
  item: PortalItem;
  route: string;
  fileStructureChanged: boolean;
  writtenFiles: string[];
  removedFiles: string[];
  files: PlannedSaveFile[];
  catalog: PortalCatalog;
}

export function computeCatalogAndDerived(nextCatalog: PortalCatalog): PlannedSaveFile[] {
  return [
    { path: 'portal/catalog.json', content: serializeCatalog(nextCatalog) },
    ...derivePortalFiles(nextCatalog),
  ];
}

/**
 * 写 catalog 及其派生文件（主页 index.mdx、各分组 _meta.json）。
 * 返回所有被写入的相对路径列表。
 */
export function writeCatalogAndDerived(nextCatalog: PortalCatalog, root = projectRoot): string[] {
  const files = computeCatalogAndDerived(nextCatalog);
  for (const entry of files) {
    writeFileAtomic(path.join(root, entry.path), entry.content);
  }
  return files.map((f) => f.path);
}

export function resolvePageSourceAbsPath(root: string, relFile: string): string {
  const normalized = relFile.replace(/\\/g, '/');
  if (!/^(?:[a-z0-9][a-z0-9-]*\/)+[a-z0-9][a-z0-9-]*\.mdx?$/.test(normalized)) {
    throw new Error(`非法的页面相对路径（须为 分组目录/页面名.md，支持多级小写连字符目录如 market/cognition/页面名.md）: ${relFile}`);
  }
  const docsRoot = path.resolve(root, 'docs', 'v1') + path.sep;
  const abs = path.resolve(root, 'docs', 'v1', normalized);
  if (!abs.startsWith(docsRoot)) {
    throw new Error('路径越界被拒绝');
  }
  return abs;
}

/**
 * 管理员/CLI 保存入口（纯落盘到 Git 源文件，不写任何运行时数据库）：
 * kind='page' 写 Markdown 文件并更新 catalog + 派生索引；kind='link' 只更新 catalog + 派生索引。
 */
export function applySavePayload(payload: Record<string, unknown>, root = projectRoot) {
  const current = loadCatalog(root);
  if (payload.kind === 'page') {
    const content = typeof payload.content === 'string' ? payload.content : '';
    if (!content.trim()) throw new Error('页面正文内容不能为空');
    const previousPage = current.groups
      .flatMap((g) => g.items)
      .find((i) => i.type === 'page' && i.slug === String(payload.slug || ''));
    const prevFile = previousPage && previousPage.type === 'page' ? previousPage.file : null;
    const { catalog: next, item } = upsertPageInCatalog(current, {
      groupId: String(payload.groupId || ''),
      slug: String(payload.slug || ''),
      title: String(payload.title || ''),
      emoji: payload.emoji ? String(payload.emoji) : undefined,
      summary: payload.summary ? String(payload.summary) : undefined,
      newGroup: payload.newGroup as never,
    });

    const abs = resolvePageSourceAbsPath(root, item.file);
    const isNewFile = !fs.existsSync(abs);
    if (isNewFile && payload.overwriteExisting !== true) {
      // 新建安全校验：若同目录已存在同名 .mdx 而目标是 .md，拒绝双份源文件
      const mdxAlt = abs.replace(/\.md$/, '.mdx');
      if (item.file.endsWith('.md') && fs.existsSync(mdxAlt)) {
        throw new Error(`已存在同名源文件 ${path.relative(root, mdxAlt)}，不允许同时存在 .md 与 .mdx 两份`);
      }
    }
    // 若 item.file 是 .md 但实际磁盘已有同名 .mdx（首次导入现有页面），更新到已有文件并同步 item.file
    let finalCatalog = next;
    let finalItem = item;
    if (!fs.existsSync(abs)) {
      const altExt = item.file.endsWith('.md') ? item.file.replace(/\.md$/, '.mdx') : item.file.replace(/\.mdx$/, '.md');
      const altAbs = resolvePageSourceAbsPath(root, altExt);
      if (fs.existsSync(altAbs)) {
        const updated = next.groups.map((g) => ({
          ...g,
          items: g.items.map((i) => (i.type === 'page' && i.slug === item.slug ? { ...i, file: altExt } : i)),
        }));
        finalCatalog = { ...next, groups: updated };
        finalItem = { ...item, file: altExt };
      }
    }

    const md = renderPageMarkdown(finalItem, content);
    if (finalItem.slug.startsWith('venus-') || prevFile?.startsWith('venus/') || finalItem.file.startsWith('venus/')) {
      const problems = checkVenusRecords(finalCatalog, (entry) =>
        entry.slug === finalItem.slug ? md : fs.readFileSync(resolvePageSourceAbsPath(root, entry.file), 'utf8'),
      );
      if (problems.length) throw new Error(problems.join('；'));
    }
    writeFileAtomic(resolvePageSourceAbsPath(root, finalItem.file), md);
    if (prevFile && prevFile !== finalItem.file) {
      // 跨分组移动时移除旧位置的源文件，避免遗留孤儿页面触发一致性门禁
      const oldAbs = resolvePageSourceAbsPath(root, prevFile);
      if (fs.existsSync(oldAbs)) fs.rmSync(oldAbs, { force: true });
    }
    const derived = writeCatalogAndDerived(finalCatalog, root);
    return {
      ok: true,
      kind: 'page',
      item: finalItem,
      route: finalItem.route,
      fileStructureChanged: isNewFile || (prevFile !== null && prevFile !== finalItem.file),
      writtenFiles: [finalItem.file.startsWith('docs/') ? finalItem.file : `docs/v1/${finalItem.file}`, ...derived],
      catalog: finalCatalog,
    };
  }

  if (payload.kind === 'link') {
    const { catalog: next, item } = upsertLinkInCatalog(current, {
      groupId: String(payload.groupId || ''),
      id: payload.id ? String(payload.id) : undefined,
      title: String(payload.title || ''),
      url: String(payload.url || ''),
      emoji: payload.emoji ? String(payload.emoji) : undefined,
      summary: payload.summary ? String(payload.summary) : undefined,
    });
    const derived = writeCatalogAndDerived(next, root);
    return { ok: true, kind: 'link', item, route: item.url, fileStructureChanged: false, writtenFiles: derived, catalog: next };
  }

  throw new Error(`未知的保存类型 kind: ${String(payload.kind)}`);
}

function toRepoDocPath(relFile: string): string {
  return relFile.startsWith('docs/') ? relFile : `docs/v1/${relFile}`;
}

function filesMatchDisk(files: PlannedSaveFile[], removedFiles: string[], root: string): boolean {
  for (const f of files) {
    const abs = path.join(root, f.path);
    try {
      if (!fs.readFileSync(abs).equals(Buffer.from(f.content, 'utf8'))) return false;
    } catch {
      return false;
    }
  }
  for (const rel of removedFiles) {
    if (fs.existsSync(path.join(root, rel))) return false;
  }
  return true;
}

/**
 * 纯计算保存将落盘的全部文件字节（不写盘），并按最终文件集合比对判断 noop。
 * 内容未变时保留旧 updatedAt，避免仅时间戳漂移造成假变更。
 */
export function planSavePayload(
  payload: Record<string, unknown>,
  root = projectRoot,
  nowIso = new Date().toISOString(),
): SavePlan {
  const current = loadCatalog(root);

  if (payload.kind === 'page') {
    const content = typeof payload.content === 'string' ? payload.content : '';
    if (!content.trim()) throw new Error('页面正文内容不能为空');
    const slug = String(payload.slug || '');
    const previousPage = current.groups
      .flatMap((g) => g.items)
      .find((i) => i.type === 'page' && i.slug === slug);
    const prevFile = previousPage && previousPage.type === 'page' ? previousPage.file : null;

    const build = (ts: string) => {
      const { catalog: next, item } = upsertPageInCatalog(current, {
        groupId: String(payload.groupId || ''),
        slug,
        title: String(payload.title || ''),
        emoji: payload.emoji ? String(payload.emoji) : undefined,
        summary: payload.summary ? String(payload.summary) : undefined,
        newGroup: payload.newGroup as never,
        nowIso: ts,
      });
      const origAbs = resolvePageSourceAbsPath(root, item.file);
      const isNewFile = !fs.existsSync(origAbs);
      if (isNewFile && payload.overwriteExisting !== true) {
        const mdxAlt = origAbs.replace(/\.md$/, '.mdx');
        if (item.file.endsWith('.md') && fs.existsSync(mdxAlt)) {
          throw new Error(`已存在同名源文件 ${path.relative(root, mdxAlt)}，不允许同时存在 .md 与 .mdx 两份`);
        }
      }
      let finalCatalog = next;
      let finalItem = item;
      if (!fs.existsSync(origAbs)) {
        const altExt = item.file.endsWith('.md') ? item.file.replace(/\.md$/, '.mdx') : item.file.replace(/\.mdx$/, '.md');
        if (fs.existsSync(resolvePageSourceAbsPath(root, altExt))) {
          finalCatalog = {
            ...next,
            groups: next.groups.map((g) => ({
              ...g,
              items: g.items.map((i) => (i.type === 'page' && i.slug === item.slug ? { ...i, file: altExt } : i)),
            })),
          };
          finalItem = { ...item, file: altExt };
        }
      }
      const md = renderPageMarkdown(finalItem, content);
      if (finalItem.slug.startsWith('venus-') || prevFile?.startsWith('venus/') || finalItem.file.startsWith('venus/')) {
        const problems = checkVenusRecords(finalCatalog, (entry) =>
          entry.slug === finalItem.slug ? md : fs.readFileSync(resolvePageSourceAbsPath(root, entry.file), 'utf8'),
        );
        if (problems.length) throw new Error(problems.join('；'));
      }
      const mdRepoPath = toRepoDocPath(finalItem.file);
      const removedFiles = prevFile && prevFile !== finalItem.file ? [toRepoDocPath(prevFile)] : [];
      const files: PlannedSaveFile[] = [...computeCatalogAndDerived(finalCatalog), { path: mdRepoPath, content: md }];
      return {
        finalCatalog,
        finalItem,
        files,
        removedFiles,
        writtenFiles: files.map((f) => f.path),
        fileStructureChanged: isNewFile || (prevFile !== null && prevFile !== finalItem.file),
      };
    };

    if (previousPage && previousPage.type === 'page') {
      const preserved = build(previousPage.updatedAt || nowIso);
      if (filesMatchDisk(preserved.files, preserved.removedFiles, root)) {
        return {
          noop: true,
          kind: 'page',
          item: previousPage,
          route: preserved.finalItem.route,
          fileStructureChanged: false,
          writtenFiles: preserved.writtenFiles,
          removedFiles: [],
          files: [],
          catalog: current,
        };
      }
    }

    const fresh = build(nowIso);
    return {
      noop: false,
      kind: 'page',
      item: fresh.finalItem,
      route: fresh.finalItem.route,
      fileStructureChanged: fresh.fileStructureChanged,
      writtenFiles: fresh.writtenFiles,
      removedFiles: fresh.removedFiles,
      files: fresh.files,
      catalog: fresh.finalCatalog,
    };
  }

  if (payload.kind === 'link') {
    const url = String(payload.url || '');
    const groupId = String(payload.groupId || '');
    let oldLink: Extract<PortalItem, { type: 'link' }> | null = null;
    try {
      const g = findGroup(current, groupId);
      const found = g.items.find((i) => i.type === 'link' && (i.id === (payload.id ? String(payload.id) : '__none__') || i.url === url));
      if (found && found.type === 'link') oldLink = found;
    } catch {
      oldLink = null;
    }

    const build = (ts: string) => {
      const { catalog: next, item } = upsertLinkInCatalog(current, {
        groupId,
        id: payload.id ? String(payload.id) : undefined,
        title: String(payload.title || ''),
        url,
        emoji: payload.emoji ? String(payload.emoji) : undefined,
        summary: payload.summary ? String(payload.summary) : undefined,
        nowIso: ts,
      });
      const files = computeCatalogAndDerived(next);
      return { next, item, files };
    };

    if (oldLink) {
      const preserved = build(oldLink.updatedAt || nowIso);
      if (filesMatchDisk(preserved.files, [], root)) {
        const linkId = oldLink.id;
        const existingItem = findGroup(current, groupId).items.find((i) => i.type === 'link' && i.id === linkId) || oldLink;
        return {
          noop: true,
          kind: 'link',
          item: existingItem,
          route: existingItem.type === 'link' ? existingItem.url : url,
          fileStructureChanged: false,
          writtenFiles: preserved.files.map((f) => f.path),
          removedFiles: [],
          files: [],
          catalog: current,
        };
      }
    }

    const fresh = build(nowIso);
    return {
      noop: false,
      kind: 'link',
      item: fresh.item,
      route: fresh.item.url,
      fileStructureChanged: false,
      writtenFiles: fresh.files.map((f) => f.path),
      removedFiles: [],
      files: fresh.files,
      catalog: fresh.next,
    };
  }

  throw new Error(`未知的保存类型 kind: ${String(payload.kind)}`);
}

export function readPageForEditor(groupId: string, slug: string, root = projectRoot) {
  const catalog = loadCatalog(root);
  const group = catalog.groups.find((g) => g.id === groupId);
  const item = group?.items.find((i) => i.type === 'page' && i.slug === slug);
  if (!group || !item || item.type !== 'page') {
    throw new Error(`未找到页面分组 ${groupId} 下的 slug=${slug}`);
  }
  const abs = resolvePageSourceAbsPath(root, item.file);
  if (!fs.existsSync(abs)) throw new Error(`源文件不存在: ${item.file}`);
  const raw = fs.readFileSync(abs, 'utf8');
  return {
    slug: item.slug,
    groupId: group.id,
    title: item.title,
    emoji: item.emoji,
    summary: item.summary,
    file: item.file,
    route: item.route,
    isMdx: item.file.endsWith('.mdx'),
    content: extractBodyForEditor(raw),
  };
}

export function checkPortalConsistency(root = projectRoot) {
  const problems: string[] = [];
  const catalog = loadCatalog(root);

  for (const derived of derivePortalFiles(catalog)) {
    const abs = path.join(root, derived.path);
    if (!fs.existsSync(abs) || fs.readFileSync(abs, 'utf8') !== derived.content) {
      problems.push(`${derived.path} 与 portal/catalog.json 不同步（请运行 node scripts/portal.mjs sync）`);
    }
  }

  const routesSeen = new Set<string>();
  const urlsSeen = new Set<string>();
  for (const group of catalog.groups) {
    if (group.dir) {
      const dirAbs = path.join(root, 'docs/v1', group.dir);
      if (fs.existsSync(dirAbs)) {
        const knownSlugs = new Set(group.items.filter((i) => i.type === 'page').map((i) => i.slug));
        for (const entry of fs.readdirSync(dirAbs)) {
          if (!/\.mdx?$/.test(entry)) continue;
          const slug = entry.replace(/\.mdx?$/, '');
          if (!knownSlugs.has(slug)) {
            problems.push(`目录 docs/v1/${group.dir} 下的 ${entry} 未登记进 portal/catalog.json（会导致侧边栏与主页不一致）`);
          }
        }
      }
    }

    for (const item of group.items) {
      if (item.type === 'page') {
        if (routesSeen.has(item.route)) problems.push(`重复路由 ${item.route}`);
        routesSeen.add(item.route);
        const abs = resolvePageSourceAbsPath(root, item.file);
        if (!fs.existsSync(abs)) problems.push(`页面文件不存在: ${item.file}`);
        else {
          // 校验同名双文件
          const alt = item.file.endsWith('.md') ? item.file.replace(/\.md$/, '.mdx') : item.file.replace(/\.mdx$/, '.md');
          if (fs.existsSync(resolvePageSourceAbsPath(root, alt))) {
            problems.push(`同名双源文件并存: ${item.file} 与 ${alt}`);
          }
        }
      } else {
        if (urlsSeen.has(item.url)) problems.push(`重复外部链接 URL: ${item.url}`);
        urlsSeen.add(item.url);
      }
    }
  }
  problems.push(...checkVenusRecords(catalog, (entry) =>
    fs.readFileSync(resolvePageSourceAbsPath(root, entry.file), 'utf8'),
  ));
  return problems;
}
