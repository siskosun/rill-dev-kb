import { normalizeImagePath, searchIndexHash } from '@rspress/core/runtime';
import {
  mergeWithDefaultItems,
  searchPagesByTokens,
  type SearchablePage,
  type TokenMatchItem,
} from './token-search.ts';

const KB_LANG = 'zh';
const indexCache = new Map<string, Promise<SearchablePage[]>>();

async function loadSearchIndex(): Promise<SearchablePage[]> {
  const cacheKey = `###${KB_LANG}`;
  let cached = indexCache.get(cacheKey);
  if (!cached) {
    cached = (async () => {
      const hashValue = (searchIndexHash as Record<string, string>)[cacheKey];
      if (!hashValue) return [];
      const url = normalizeImagePath(`/static/search_index.${KB_LANG}.${hashValue}.json`);
      const res = await fetch(url);
      if (!res.ok) return [];
      return (await res.json()) as SearchablePage[];
    })().catch((error) => {
      indexCache.delete(cacheKey);
      throw error;
    });
    indexCache.set(cacheKey, cached);
  }
  return cached;
}

/**
 * 官方 searchHooks.onSearch：把「默认整串匹配结果」与「分词 AND 匹配结果」合并成单个 default 分组。
 */
export async function onSearch(
  query: string,
  defaultSearchResult: Array<{ group: string; renderType: string; result: TokenMatchItem[] }>,
): Promise<void> {
  if (!query || !query.trim()) return;
  try {
    const pages = await loadSearchIndex();
    if (pages.length === 0) return;

    const tokenItems = searchPagesByTokens(pages, query, 20);
    const merged = mergeWithDefaultItems(tokenItems, defaultSearchResult, 20);

    defaultSearchResult.splice(0, defaultSearchResult.length, {
      group: 'default',
      renderType: 'default',
      result: merged,
    });
  } catch {
    // 索引加载失败时保留默认检索结果
  }
}
