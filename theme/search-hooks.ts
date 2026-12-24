import { normalizeImagePath, searchIndexHash } from '@rspress/core/runtime';
import {
  getCurrentVersionFromPath,
  mergeWithDefaultItems,
  searchPagesByTokens,
  type SearchablePage,
  type TokenMatchItem,
} from './token-search.ts';
import { KB_DEFAULT_VERSION, KB_LANG, KB_VERSIONS } from './kb-constants.ts';

const indexCache = new Map<string, Promise<SearchablePage[]>>();

async function loadVersionIndex(version: string): Promise<SearchablePage[]> {
  const cacheKey = `${version}###${KB_LANG}`;
  let cached = indexCache.get(cacheKey);
  if (!cached) {
    cached = (async () => {
      const hashValue = (searchIndexHash as Record<string, string>)[cacheKey];
      if (!hashValue) return [];
      const versionPart = `.${version.replace('.', '_')}`;
      const url = normalizeImagePath(`/static/search_index${versionPart}.${KB_LANG}.${hashValue}.json`);
      const res = await fetch(url);
      if (!res.ok) return [];
      return (await res.json()) as SearchablePage[];
    })().catch((error) => {
      // 失败的请求不能永久留在缓存里，下一次查询允许重试
      indexCache.delete(cacheKey);
      throw error;
    });
    indexCache.set(cacheKey, cached);
  }
  return cached;
}

/**
 * 官方 searchHooks.onSearch：把「默认整串匹配结果」与「分词 AND 匹配结果」合并成单个 default 分组。
 * 原地 splice 替换 matchedResult（length=1），使 SearchPanel 直接渲染统一列表而不是多 Tab。
 */
export async function onSearch(
  query: string,
  defaultSearchResult: Array<{ group: string; renderType: string; result: TokenMatchItem[] }>,
): Promise<void> {
  if (!query || !query.trim()) return;
  try {
    const base = normalizeImagePath('/');
    const version = getCurrentVersionFromPath(
      window.location.pathname,
      base,
      KB_DEFAULT_VERSION,
      KB_VERSIONS,
    );
    const pages = await loadVersionIndex(version);
    if (pages.length === 0) return;

    const tokenItems = searchPagesByTokens(pages, query, 20);
    const merged = mergeWithDefaultItems(tokenItems, defaultSearchResult, 20);

    defaultSearchResult.splice(0, defaultSearchResult.length, {
      group: 'default',
      renderType: 'default',
      result: merged,
    });
  } catch {
    // 索引加载失败时保留默认检索结果，不影响阅读
  }
}
