import fs from 'node:fs';
import path from 'node:path';
import {
  SLUG_PATTERN,
  derivePortalFiles,
  findPageItem,
  upsertPageInCatalog,
  type PortalCatalog,
  type PortalPageItem,
} from '../theme/portal-shared.ts';
import {
  checkPortalConsistency,
  loadCatalog,
  resolvePageSourceAbsPath,
  writeCatalogAndDerived,
} from './portal-store.ts';
import { checkVenusRecords } from './venus-records.ts';

export interface ImportItemSummary {
  slug: string;
  title: string;
  file: string;
  route: string;
}

export interface ImportSkipEntry {
  file: string;
  slug: string;
  reasons: string[];
}

export interface ImportPagesOptions {
  root: string;
  groupId?: string;
  dir?: string;
  partial?: boolean;
  dryRun?: boolean;
}

export interface ImportPagesResult {
  ok: boolean;
  dryRun: boolean;
  partial: boolean;
  noop?: boolean;
  groupId: string;
  dir: string;
  imported: ImportItemSummary[];
  skipped: ImportSkipEntry[];
  writtenFiles: string[];
  errors: string[];
  catalog?: PortalCatalog;
  problems?: string[];
  message: string;
}

interface CandidateFile {
  fileName: string;
  relFile: string;
  slug: string;
}

function isRepairableByImport(problem: string): boolean {
  return problem.includes('未登记进 portal/catalog.json') || problem.includes('与 portal/catalog.json 不同步');
}

function parseFrontmatterScalar(raw: string): string {
  const v = raw.trim();
  if (!v) return '';
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(v);
      return typeof parsed === 'string' ? parsed : v;
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1);
  return v;
}

export function parseFrontmatterFields(markdown: string): Record<string, string> {
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = parseFrontmatterScalar(kv[2]);
  }
  return out;
}

function extractTitleFromMarkdown(raw: string, slug: string): { title: string; summary: string; emoji: string } {
  const fm = parseFrontmatterFields(raw);
  let title = (fm.title || '').trim();
  if (!title) {
    const body = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    const h1 = /^#\s+(.+)$/m.exec(body);
    title = h1 ? h1[1].trim() : slug;
  }
  return {
    title,
    summary: (fm.description || '').trim(),
    emoji: (fm.emoji || '').trim() || '📄',
  };
}

function snapshotFiles(root: string, relPaths: string[]): Map<string, Buffer | null> {
  const backups = new Map<string, Buffer | null>();
  for (const rel of relPaths) {
    const abs = path.join(root, rel);
    backups.set(rel, fs.existsSync(abs) ? fs.readFileSync(abs) : null);
  }
  return backups;
}

function restoreSnapshot(root: string, backups: Map<string, Buffer | null>) {
  for (const [rel, data] of backups) {
    const abs = path.join(root, rel);
    if (data === null) {
      fs.rmSync(abs, { force: true });
    } else {
      fs.writeFileSync(abs, data);
    }
  }
}

export function importDirectoryToCatalog(options: ImportPagesOptions): ImportPagesResult {
  const { root } = options;
  const partial = options.partial === true;
  const dryRun = options.dryRun === true;
  const baseCat = loadCatalog(root);

  const group = options.groupId
    ? baseCat.groups.find((g) => g.id === options.groupId || g.title === options.groupId)
    : options.dir
      ? baseCat.groups.find((g) => g.dir === String(options.dir).replace(/^\/+|\/+$/g, ''))
      : undefined;

  const baseResult = (overrides: Partial<ImportPagesResult>): ImportPagesResult => ({
    ok: false,
    dryRun,
    partial,
    groupId: group?.id || String(options.groupId || ''),
    dir: group?.dir || String(options.dir || ''),
    imported: [],
    skipped: [],
    writtenFiles: [],
    errors: [],
    message: '',
    ...overrides,
  });

  if (!group) {
    return baseResult({
      errors: [`找不到目标分组（groupId=${options.groupId || ''}, dir=${options.dir || ''}），请先用 portal.mjs list 查看分组`],
      message: '目标分组不存在，未修改任何文件',
    });
  }
  if (!group.dir) {
    return baseResult({
      groupId: group.id,
      errors: [`分组「${group.title}」是纯外部链接分组（dir 为空），不能导入正文文件`],
      message: '目标分组不支持正文导入',
    });
  }

  const groupDir = group.dir;
  const resultMeta = { groupId: group.id, dir: groupDir };
  const docsV1Root = path.resolve(root, 'docs', 'v1');
  const dirAbs = path.resolve(docsV1Root, groupDir);
  if (!dirAbs.startsWith(docsV1Root + path.sep)) {
    return baseResult({ ...resultMeta, errors: ['分组目录越界，已拒绝'], message: '分组目录非法' });
  }
  if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
    return baseResult({ ...resultMeta, errors: [`目录不存在：docs/v1/${groupDir}`], message: '目标目录不存在' });
  }

  const beforeProblems = checkPortalConsistency(root);
  const blockingBaseline = beforeProblems.filter((p) => !isRepairableByImport(p));
  if (blockingBaseline.length > 0) {
    return baseResult({
      ...resultMeta,
      errors: ['仓库当前存在非导入可修复的目录不一致，已拒绝导入（请先修复或 portal.mjs sync）：', ...blockingBaseline],
      problems: beforeProblems,
      message: '仓库基线不一致，未修改任何文件',
    });
  }

  const allFileNames = new Set(
    fs.readdirSync(dirAbs, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name),
  );
  const knownSlugs = new Set(group.items.filter((i) => i.type === 'page').map((i) => i.slug));

  const skipped: ImportSkipEntry[] = [];
  const candidates: CandidateFile[] = [];

  for (const fileName of [...allFileNames].sort()) {
    if (!/\.mdx?$/i.test(fileName)) continue;
    const slug = fileName.replace(/\.mdx?$/, '');
    if (knownSlugs.has(slug)) continue;
    const relFile = `${groupDir}/${fileName}`;
    const reasons: string[] = [];
    if (slug === 'index') reasons.push('index 是目录索引页保留名，请改用普通 slug 文件名或手动 add-page');
    if (!SLUG_PATTERN.test(slug)) reasons.push('文件名 slug 只能包含 1-64 位小写字母、数字、连字符，且以字母或数字开头');
    if (allFileNames.has(`${slug}.md`) && allFileNames.has(`${slug}.mdx`)) {
      reasons.push('同名 .md 与 .mdx 双源文件并存，请先只保留一份');
    }
    if (reasons.length > 0) skipped.push({ file: relFile, slug, reasons });
    else candidates.push({ fileName, relFile, slug });
  }

  let workingCat: PortalCatalog = structuredClone(baseCat);
  const accepted: ImportItemSummary[] = [];
  const readFromDisk = (entry: PortalPageItem) =>
    fs.readFileSync(resolvePageSourceAbsPath(root, entry.file), 'utf8');
  const baseVenusProblems = new Set(checkVenusRecords(baseCat, readFromDisk));

  for (const cand of candidates) {
    const otherOwner = findPageItem(workingCat, cand.slug);
    if (otherOwner) {
      skipped.push({
        file: cand.relFile,
        slug: cand.slug,
        reasons: [`slug 已被分组「${otherOwner.group.title}」使用，为避免跨组移动请先手动处理`],
      });
      continue;
    }

    try {
      const raw = fs.readFileSync(path.join(dirAbs, cand.fileName), 'utf8');
      const { title, summary, emoji } = extractTitleFromMarkdown(raw, cand.slug);
      const { catalog: next, item } = upsertPageInCatalog(workingCat, {
        groupId: group.id,
        slug: cand.slug,
        title,
        summary,
        emoji,
      });
      const nextItem: PortalPageItem = { ...item, file: cand.relFile };
      const nextCat: PortalCatalog = {
        ...next,
        groups: next.groups.map((g) =>
          g.id === group.id
            ? { ...g, items: g.items.map((i) => (i.type === 'page' && i.slug === cand.slug ? nextItem : i)) }
            : g,
        ),
      };
      const routeCount = nextCat.groups
        .flatMap((g) => g.items)
        .filter((i) => i.type === 'page' && i.route === nextItem.route).length;
      if (routeCount !== 1) {
        skipped.push({ file: cand.relFile, slug: cand.slug, reasons: [`路由冲突：${nextItem.route}`] });
        continue;
      }

      const newVenusProblems = checkVenusRecords(nextCat, readFromDisk).filter((p) => !baseVenusProblems.has(p));
      if (newVenusProblems.length > 0) {
        skipped.push({ file: cand.relFile, slug: cand.slug, reasons: newVenusProblems });
        continue;
      }

      workingCat = nextCat;
      accepted.push({ slug: nextItem.slug, title: nextItem.title, file: nextItem.file, route: nextItem.route });
    } catch (error) {
      skipped.push({
        file: cand.relFile,
        slug: cand.slug,
        reasons: [error instanceof Error ? error.message : String(error)],
      });
    }
  }

  const canCommit = partial || skipped.length === 0;
  const derivedPreview = derivePortalFiles(canCommit ? workingCat : baseCat).map((f) => f.path);

  if (!canCommit) {
    const errors = skipped.map((s) => `${s.file}：${s.reasons.join('；')}`);
    return baseResult({
      ...resultMeta,
      skipped,
      errors,
      message: `共 ${skipped.length} 个文件未通过校验。默认整批事务模式未导入任何文件、未修改 catalog；可修正后重试，或显式使用 partial 只导入通过项`,
    });
  }

  if (accepted.length === 0 && skipped.length === 0) {
    return baseResult({
      ...resultMeta,
      ok: true,
      noop: true,
      message: `docs/v1/${groupDir} 下没有未登记的新页面，无需导入`,
    });
  }

  if (accepted.length === 0) {
    return baseResult({
      ...resultMeta,
      skipped,
      errors: skipped.map((s) => `${s.file}：${s.reasons.join('；')}`),
      message: '没有任何可导入的合法文件，未修改 catalog',
    });
  }

  if (dryRun) {
    return baseResult({
      ...resultMeta,
      ok: true,
      imported: accepted,
      skipped,
      catalog: workingCat,
      message: `预检通过（dry-run，未写盘、未触发构建）：可导入 ${accepted.length} 篇${skipped.length ? `，跳过 ${skipped.length} 个（partial 模式）` : ''}`,
    });
  }

  const relTargets = [...new Set(['portal/catalog.json', ...derivedPreview, ...derivePortalFiles(baseCat).map((f) => f.path)])];
  const backups = snapshotFiles(root, relTargets);
  let written: string[] = [];
  try {
    written = writeCatalogAndDerived(workingCat, root);
  } catch (error) {
    restoreSnapshot(root, backups);
    return baseResult({
      ...resultMeta,
      skipped,
      errors: [error instanceof Error ? error.message : String(error)],
      message: '写入 catalog 失败，已回滚全部目录文件',
    });
  }

  const afterProblems = checkPortalConsistency(root);
  const afterBlocking = afterProblems.filter((p) => !isRepairableByImport(p));
  const stillUnregisteredAccepted = afterProblems.filter((p) =>
    accepted.some((a) => p.includes(`下的 ${a.file.split('/').pop()} 未登记进`)),
  );
  if (afterBlocking.length > 0 || stillUnregisteredAccepted.length > 0) {
    restoreSnapshot(root, backups);
    return baseResult({
      ...resultMeta,
      skipped,
      errors: [...afterBlocking, ...stillUnregisteredAccepted],
      message: '写入后一致性校验未通过，已回滚全部目录文件',
    });
  }

  return baseResult({
    ...resultMeta,
    ok: true,
    imported: accepted,
    skipped,
    writtenFiles: written,
    catalog: workingCat,
    problems: afterProblems,
    message: `已导入 ${accepted.length} 篇到「${group.title}」并同步 catalog 与派生文件${skipped.length ? `（跳过 ${skipped.length} 个不合规文件）` : ''}`,
  });
}
