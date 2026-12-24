export interface SearchablePage {
  title?: string;
  content?: string;
  routePath: string;
  toc?: Array<{ id?: string; text: string; depth?: number }>;
}

export interface TokenMatchItem {
  type: 'title' | 'content';
  title: string;
  header: string;
  link: string;
  query: string;
  highlightInfoList: Array<{ start: number; length: number }>;
  statement?: string;
}

export function normalizeSearchText(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
}

const CJK_RUN = /[一-鿿]+/g;

/**
 * 无 Intl.Segmenter 环境下的纯回退切词（单独导出便于直接单测）：
 * 按空白拆段，段内拉丁/数字/下划线连续成词，CJK 逐字成词。
 */
export function fallbackSegmentQuery(query: string): string[] {
  const tokens: string[] = [];
  for (const part of query.trim().split(/\s+/)) {
    if (!part) continue;
    let lastIndex = 0;
    for (const m of part.matchAll(CJK_RUN)) {
      const start = m.index ?? 0;
      if (start > lastIndex) {
        const latin = normalizeSearchText(part.slice(lastIndex, start)).trim();
        if (latin) tokens.push(latin);
      }
      for (const ch of m[0]) tokens.push(normalizeSearchText(ch));
      lastIndex = start + m[0].length;
    }
    if (lastIndex < part.length) {
      const tail = normalizeSearchText(part.slice(lastIndex)).trim();
      if (tail) tokens.push(tail);
    }
  }
  return [...new Set(tokens)];
}

/**
 * 把查询切成用于 AND 检索的词元（优先 Intl.Segmenter，带特性检测回退）。
 */
export function segmentQuery(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    const tokens = [...segmenter.segment(trimmed)]
      .filter((s) => s.isWordLike)
      .map((s) => normalizeSearchText(s.segment.trim()))
      .filter(Boolean);
    if (tokens.length > 0) return [...new Set(tokens)];
  }
  return fallbackSegmentQuery(trimmed);
}

export function getCurrentVersionFromPath(
  pathname: string,
  base: string,
  defaultVersion: string,
  versions: string[],
): string {
  let rel = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\/+/, '');
  rel = rel.replace(/^\/+/, '');
  for (const v of versions) {
    if (v !== defaultVersion && (rel === v || rel.startsWith(`${v}/`))) {
      return v;
    }
  }
  return defaultVersion;
}

interface NormalizedPageFields {
  rawTitle: string;
  rawContent: string;
  rawTocText: string;
  titleN: string;
  titleCompact: string;
  contentN: string;
  contentCompact: string;
  headersN: string;
}

// 以页面对象为键缓存归一化结果，并校验原始字符串未变（防止修改内容后命中旧缓存）
const normalizedCache = new WeakMap<SearchablePage, NormalizedPageFields>();

function getNormalizedFields(page: SearchablePage, titleRaw: string, contentRaw: string): NormalizedPageFields {
  const rawTocText = (page.toc || []).map((h) => h.text).join(' ');
  const cached = normalizedCache.get(page);
  if (
    cached &&
    cached.rawTitle === titleRaw &&
    cached.rawContent === contentRaw &&
    cached.rawTocText === rawTocText
  ) {
    return cached;
  }
  const titleN = normalizeSearchText(titleRaw);
  const contentN = normalizeSearchText(contentRaw);
  const fields: NormalizedPageFields = {
    rawTitle: titleRaw,
    rawContent: contentRaw,
    rawTocText,
    titleN,
    titleCompact: titleN.replace(/\s+/g, ''),
    contentN,
    contentCompact: contentN.replace(/\s+/g, ''),
    headersN: normalizeSearchText(rawTocText),
  };
  normalizedCache.set(page, fields);
  return fields;
}

interface TokenMatcher {
  text: string;
  /** 单个 ASCII 字母用词边界匹配（防止 'C++' 的 'c' 命中满屏英文单词里的字母 c） */
  boundaryRe?: RegExp;
}

function buildMatchers(tokens: string[]): TokenMatcher[] {
  return tokens.map((text) => ({
    text,
    boundaryRe: /^[a-z]$/.test(text) ? new RegExp(`(?<![a-z0-9_])${text}(?![a-z0-9_])`) : undefined,
  }));
}

function fieldMatches(field: string, matcher: TokenMatcher): boolean {
  return matcher.boundaryRe ? matcher.boundaryRe.test(field) : field.includes(matcher.text);
}

function findTokenIndex(field: string, matcher: TokenMatcher): number {
  if (matcher.boundaryRe) return field.search(matcher.boundaryRe);
  return field.indexOf(matcher.text);
}

function makeExcerpt(rawContent: string, matchers: TokenMatcher[], maxLen = 108): string {
  const compact = rawContent.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const lower = normalizeSearchText(compact);
  let firstIdx = -1;
  for (const m of matchers) {
    const idx = findTokenIndex(lower, m);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx;
  }
  const start = Math.max(0, (firstIdx === -1 ? 0 : firstIdx) - 32);
  const end = Math.min(compact.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${compact.slice(start, end)}${end < compact.length ? '…' : ''}`;
}

function pickSectionAnchor(page: SearchablePage, matchers: TokenMatcher[]): string | null {
  for (const header of page.toc || []) {
    if (!header.id) continue;
    const headerN = normalizeSearchText(header.text);
    if (matchers.some((m) => fieldMatches(headerN, m))) {
      return header.id;
    }
  }
  return null;
}

/**
 * 分词 AND 检索：要求每个词元都在页面的标题/大纲/正文至少一处出现（单字母拉丁按词边界匹配），再按精确度打分排序。
 */
export function searchPagesByTokens(
  pages: SearchablePage[],
  query: string,
  limit = 20,
): TokenMatchItem[] {
  const tokens = segmentQuery(query);
  if (tokens.length === 0) return [];
  const matchers = buildMatchers(tokens);

  const qCompact = normalizeSearchText(query).replace(/\s+/g, '');
  const scored: Array<{ item: TokenMatchItem; score: number }> = [];

  for (const page of pages) {
    const titleRaw = page.title || page.routePath;
    const contentRaw = page.content || '';
    const fields = getNormalizedFields(page, titleRaw, contentRaw);

    let allTokensPresent = true;
    let score = 0;
    for (const matcher of matchers) {
      const inTitle = fieldMatches(fields.titleN, matcher);
      const inHeader = fieldMatches(fields.headersN, matcher);
      const inContent = fieldMatches(fields.contentN, matcher);
      if (!inTitle && !inHeader && !inContent) {
        allTokensPresent = false;
        break;
      }
      if (inTitle) score += 12;
      if (inHeader) score += 5;
      if (inContent) score += 2;
    }
    if (!allTokensPresent) continue;

    if (qCompact && fields.titleCompact.includes(qCompact)) score += 100;
    if (qCompact && fields.contentCompact.includes(qCompact)) score += 40;

    const titleExact = Boolean(qCompact) && fields.titleCompact.includes(qCompact);
    const anchor = !titleExact ? pickSectionAnchor(page, matchers) : null;
    scored.push({
      score: score - titleRaw.length * 0.05,
      item: {
        type: titleExact ? 'title' : 'content',
        title: titleRaw,
        header: titleRaw,
        link: anchor ? `${page.routePath}#${anchor}` : page.routePath,
        query,
        // 留空高亮数组可让原生 SuggestItem 原样输出完整文本，避免中英混排字节偏移错切
        highlightInfoList: [],
        ...(titleExact ? {} : { statement: makeExcerpt(contentRaw, matchers) }),
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.item);
}

function canonicalPageKey(link: string): string {
  const withoutHash = link.split('#')[0];
  const normalized = withoutHash.replace(/\/+$/, '');
  return normalized || '/';
}

/**
 * 合并分词结果与默认结果：按去锚点、去尾斜杠的页面路径去重（避免同页出现「页面级 + #小节」两条）。
 * limit 默认 20（分词增强视图有意比默认 7 条展示更多候选）。
 */
export function mergeWithDefaultItems(
  tokenItems: TokenMatchItem[],
  defaultGroups: Array<{ result?: TokenMatchItem[] }>,
  limit = 20,
): TokenMatchItem[] {
  const seen = new Set<string>();
  const merged: TokenMatchItem[] = [];
  for (const item of tokenItems) {
    const key = canonicalPageKey(item.link);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  for (const group of defaultGroups) {
    for (const item of group.result || []) {
      const key = canonicalPageKey(item.link);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged.slice(0, limit);
}
