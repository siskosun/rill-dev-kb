export interface PortalPageItem {
  type: 'page';
  slug: string;
  file: string;
  route: string;
  title: string;
  emoji: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface PortalLinkItem {
  type: 'link';
  id: string;
  url: string;
  title: string;
  emoji: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export type PortalItem = PortalPageItem | PortalLinkItem;

export interface PortalGroup {
  id: string;
  title: string;
  icon: string;
  dir: string | null;
  showOnHome: boolean;
  items: PortalItem[];
}

export interface PortalCatalog {
  site: {
    icon: string;
    title: string;
    subtitle: string;
    summary: string;
  };
  groups: PortalGroup[];
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function validateSlug(slug: string, label = 'slug'): string {
  const value = slug.trim();
  if (!SLUG_PATTERN.test(value)) {
    throw new Error(`${label} 只能包含小写字母、数字和连字符，且以字母或数字开头（1-64 位），当前为: "${slug}"`);
  }
  return value;
}

export function validateHttpUrl(rawUrl: string): string {
  const value = rawUrl.trim();
  if (!value) throw new Error('外部链接 URL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`不是合法的 URL: "${rawUrl}"（请填写完整的 https://... 地址）`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('外部链接仅支持 http:// 或 https:// 协议（安全限制）');
  }
  return parsed.toString();
}

export function findGroup(catalog: PortalCatalog, groupIdOrTitle: string): PortalGroup {
  const group = catalog.groups.find(
    (g) => g.id === groupIdOrTitle || g.title === groupIdOrTitle,
  );
  if (!group) {
    throw new Error(`找不到分组 "${groupIdOrTitle}"，现有分组: ${catalog.groups.map((g) => `${g.title}(${g.id})`).join(', ')}`);
  }
  return group;
}

function requireNonEmpty(value: string | undefined, label: string, maxLen: number): string {
  const v = (value ?? '').trim();
  if (!v) throw new Error(`${label} 不能为空`);
  if (v.length > maxLen) throw new Error(`${label} 长度不能超过 ${maxLen} 字符`);
  return v;
}

export function makeLinkId(url: string): string {
  const normalized = validateHttpUrl(url);
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  const hostPart = new URL(normalized).hostname.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
  return `link-${hostPart}-${hash.toString(36)}`;
}

export function findPageItem(catalog: PortalCatalog, slug: string): { group: PortalGroup; item: PortalPageItem } | null {
  for (const group of catalog.groups) {
    for (const item of group.items) {
      if (item.type === 'page' && item.slug === slug) return { group, item };
    }
  }
  return null;
}

export function upsertPageInCatalog(
  catalog: PortalCatalog,
  input: {
    groupId: string;
    slug: string;
    title: string;
    emoji?: string;
    summary?: string;
    nowIso?: string;
    newGroup?: { id?: string; title: string; dir: string; icon?: string };
  },
): { catalog: PortalCatalog; item: PortalPageItem } {
  const nowIso = input.nowIso || new Date().toISOString();
  const slug = validateSlug(input.slug, '页面 slug');
  const title = requireNonEmpty(input.title, '页面标题', 80);
  const summary = (input.summary ?? '').trim().slice(0, 200);

  let next = structuredClone(catalog);
  let group: PortalGroup;
  if (input.newGroup) {
    const dir = validateSlug(input.newGroup.dir, '分组目录名');
    const id = validateSlug(input.newGroup.id || dir, '分组 id');
    if (next.groups.some((g) => g.id === id || g.dir === dir)) {
      throw new Error(`分组 id 或目录名已存在: ${id}/${dir}`);
    }
    group = {
      id,
      title: requireNonEmpty(input.newGroup.title, '新分组标题', 40),
      icon: input.newGroup.icon?.trim() || '📁',
      dir,
      showOnHome: true,
      items: [],
    };
    next.groups.push(group);
  } else {
    const existingGroup = findGroup(next, input.groupId);
    if (!existingGroup.dir) {
      throw new Error(`分组「${existingGroup.title}」是纯外部链接分组（dir 为空），不能放正文页面；请换一个有目录的分组`);
    }
    group = existingGroup;
  }

  // Venus 稳定入口不能被跨分组移动或与其他分组共用 slug；市场分析为独立 market 顶层分组。
  const isVenusSlug = slug.startsWith('venus-');
  if (isVenusSlug ? !isVenusGroup(group) : isVenusGroup(group)) {
    throw new Error('Venus 页必须使用 venus- 前缀且放在 Venus 目录分组（venus 或其子目录组），市场内容请放入 market 分组');
  }

  // 同 slug 跨分组视为移动分组：先从其他分组移除该 slug
  for (const g of next.groups) {
    if (g.id !== group.id) {
      g.items = g.items.filter((i) => !(i.type === 'page' && i.slug === slug));
    }
  }

  const existingIdx = group.items.findIndex((i) => i.type === 'page' && i.slug === slug);
  const oldItem = existingIdx >= 0 ? (group.items[existingIdx] as PortalPageItem) : null;
  const ext = oldItem?.file.endsWith('.mdx') ? '.mdx' : '.md';
  const file = `${group.dir}/${slug}${ext}`;
  const route = `/${group.dir}/${slug}`;

  const item: PortalPageItem = {
    type: 'page',
    slug,
    file,
    route,
    title,
    emoji: (input.emoji ?? oldItem?.emoji ?? '📄').trim() || '📄',
    summary: summary || oldItem?.summary || '',
    createdAt: oldItem?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  if (existingIdx >= 0) group.items[existingIdx] = item;
  else group.items.push(item);

  return { catalog: next, item };
}

export function upsertLinkInCatalog(
  catalog: PortalCatalog,
  input: {
    groupId: string;
    id?: string;
    title: string;
    url: string;
    emoji?: string;
    summary?: string;
    nowIso?: string;
  },
): { catalog: PortalCatalog; item: PortalLinkItem } {
  const nowIso = input.nowIso || new Date().toISOString();
  const url = validateHttpUrl(input.url);
  const title = requireNonEmpty(input.title, '链接标题', 80);
  const summary = (input.summary ?? '').trim().slice(0, 200);

  const next = structuredClone(catalog);
  const group = findGroup(next, input.groupId);
  const id = input.id || makeLinkId(url);

  // 同一分组内按 id 或同一 URL 更新，避免重复卡片/目录项
  let existingIdx = group.items.findIndex((i) => i.type === 'link' && (i.id === id || i.url === url));
  const oldItem = existingIdx >= 0 ? (group.items[existingIdx] as PortalLinkItem) : null;
  const finalId = oldItem ? oldItem.id : id;

  // 其他分组若已有完全相同的 id，移动或拒绝冲突
  for (const g of next.groups) {
    if (g.id !== group.id) {
      const dup = g.items.find((i) => i.type === 'link' && i.id === finalId);
      if (dup) throw new Error(`链接 id ${finalId} 已存在于分组 ${g.title}`);
    }
  }

  const item: PortalLinkItem = {
    type: 'link',
    id: finalId,
    url,
    title,
    emoji: (input.emoji ?? oldItem?.emoji ?? '🔗').trim() || '🔗',
    summary: summary || oldItem?.summary || '',
    createdAt: oldItem?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  if (existingIdx >= 0) group.items[existingIdx] = item;
  else group.items.push(item);
  return { catalog: next, item };
}

function yamlQuote(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, ' ').trim());
}

export function renderPageMarkdown(item: Pick<PortalPageItem, 'title' | 'summary'>, bodyContent: string): string {
  const body = bodyContent.trim();
  const fm = ['---', `title: ${yamlQuote(item.title)}`, `description: ${yamlQuote(item.summary || item.title)}`, '---'].join('\n');
  return `${fm}\n\n${body}\n`;
}

/**
 * 从 .md/.mdx 源文本（或 SSG-MD 生成的 .md 文本）提取纯正文用于编辑器回填：
 * 去掉 frontmatter、SSG-MD 顶部 AI 提示引用块和首个一级标题。
 */
export function extractBodyForEditor(markdown: string): string {
  let text = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  text = text.replace(/^\s*> For AI agents:[^\n]*\n/, '');
  text = text.trimStart();
  if (text.startsWith('# ')) {
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
  }
  return text.trim() + '\n';
}

export function renderGroupMetaJson(group: PortalGroup): string {
  const slugs = group.items.filter((i): i is PortalPageItem => i.type === 'page').map((i) => i.slug);
  return `${JSON.stringify(slugs, null, 2)}\n`;
}

export const HOME_GROUP_PREVIEW_LIMIT = 6;
export const HOME_GROUP_FULL_MAX_ITEMS = 8;

export function shouldLimitHomeGroup(catalog: PortalCatalog, group: PortalGroup): boolean {
  if (group.items.length === 0) return false;
  const hasChildDir = Boolean(
    group.dir && catalog.groups.some((other) => other.id !== group.id && other.dir && other.dir.startsWith(`${group.dir}/`)),
  );
  return hasChildDir || group.items.length > HOME_GROUP_FULL_MAX_ITEMS;
}

export function renderPortalIndexMdx(catalog: PortalCatalog): string {
  const lines = [
    '---',
    `title: ${yamlQuote(catalog.site.title)}`,
    `description: ${yamlQuote(catalog.site.summary)}`,
    '---',
    '',
    "import { PortalHero, PortalGroupGrid, PortalApiSummary } from '../../web/portal/PortalHome';",
    '',
    '<PortalHero />',
    '',
  ];
  for (const group of catalog.groups) {
    if (group.showOnHome === false || group.items.length === 0) continue;
    const tag = shouldLimitHomeGroup(catalog, group)
      ? `<PortalGroupGrid groupId="${group.id}" limit={${HOME_GROUP_PREVIEW_LIMIT}} />`
      : `<PortalGroupGrid groupId="${group.id}" />`;
    lines.push(`## ${group.title}`, '', tag, '');
  }
  lines.push('## API 参考', '', '<PortalApiSummary />', '');
  return lines.join('\n');
}

export function isVenusGroup(group: Pick<PortalGroup, 'id' | 'dir'>): boolean {
  return group.id === 'venus' || group.dir === 'venus' || Boolean(group.dir && group.dir.startsWith('venus/'));
}

export function isMarketGroup(group: Pick<PortalGroup, 'id' | 'dir'>): boolean {
  return group.id === 'market' || group.dir === 'market' || Boolean(group.dir && group.dir.startsWith('market/'));
}

export function isMarketItem(item: PortalItem): boolean {
  if (item.type === 'page') {
    return item.file.startsWith('market/') || item.route === '/market' || item.route.startsWith('/market/');
  }
  return false;
}

export function filterCatalogForMarketVisibility(catalog: PortalCatalog, canViewMarket: boolean): PortalCatalog {
  if (canViewMarket) return catalog;
  return {
    ...catalog,
    groups: catalog.groups
      .filter((g) => !isMarketGroup(g))
      .map((g) => ({ ...g, items: g.items.filter((i) => !isMarketItem(i)) })),
  };
}

/**
 * 判断一个站内 URL 或请求相对路径是否属于 /market 路由空间（兼容带 base 前缀与 .html/.md 后缀）。
 */
export function isMarketUrlPath(rawUrl: string, basePath = '/'): boolean {
  if (typeof rawUrl !== 'string') return false;
  let u = rawUrl.trim().split('#')[0].split('?')[0];
  const b = basePath && basePath !== '/' ? '/' + basePath.replace(/^\/+|\/+$/g, '') : '';
  if (b && (u === b || u.startsWith(b + '/'))) u = u.slice(b.length);
  u = u.replace(/^\/+/, '');
  u = u.replace(/\.(html|md)$/i, '').replace(/\/+$/, '');
  return u === 'market' || u.startsWith('market/');
}

export function paginateItems<T>(items: readonly T[], pageIndex: number, pageSize = 50) {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / size));
  const safeIndex = Math.min(Math.max(0, Math.floor(pageIndex) || 0), totalPages - 1);
  const start = safeIndex * size;
  return {
    pageItems: items.slice(start, start + size) as T[],
    pageIndex: safeIndex,
    totalPages,
    totalItems,
    pageSize: size,
  };
}

export interface GeneratedFileEntry {
  path: string;
  content: string;
}

/**
 * 由 catalog 生成全部派生文件（主页 index.mdx 与各分组 _meta.json）。
 * 纯函数，供 Node 落盘、浏览器 File System Access 写入与下载导出共用，保证三种保存路径产物完全一致。
 */
export function derivePortalFiles(catalog: PortalCatalog): GeneratedFileEntry[] {
  const files: GeneratedFileEntry[] = [
    { path: 'docs/v1/index.mdx', content: renderPortalIndexMdx(catalog) },
  ];
  for (const group of catalog.groups) {
    if (!group.dir) continue;
    files.push({
      path: `docs/v1/${group.dir}/_meta.json`,
      content: renderGroupMetaJson(group),
    });
  }
  return files;
}

export function formatRelativeUpdate(iso: string, nowMs = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '最近更新';
  const diffDays = Math.floor((nowMs - time) / 86_400_000);
  if (diffDays <= 0) return '今天更新';
  if (diffDays === 1) return '昨天更新';
  if (diffDays < 30) return `${diffDays} 天前更新`;
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function extractFirstHttpUrl(text: string): string | null {
  if (typeof text !== 'string') return null;
  const mdMatch = text.match(/\[[^\]]*\]\(\s*(https?:\/\/[^\s)]+)\s*\)/i);
  if (mdMatch) return mdMatch[1].replace(/[.,;:!?]+$/, '');
  const m = text.match(/https?:\/\/[^\s<>"'，。；、）)】\]」』]+/i);
  if (!m) return null;
  return m[0].replace(/[.,;:!?]+$/, '');
}
