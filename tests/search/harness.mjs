import fs from 'node:fs';
import path from 'node:path';
import { Document } from 'flexsearch';

// 参数与 node_modules/@rspress/core@2.2.0/dist/eject-theme/components/Search/logic/providers/LocalProvider.ts 逐项对齐
const CJK_REGEX_SOURCE =
  '[\\u3131-\\u314e|\\u314f-\\u3163|\\uac00-\\ud7a3]|[\\u4E00-\\u9FCC\\u3400-\\u4DB5\\uFA0E\\uFA0F\\uFA11\\uFA13\\uFA14\\uFA1F\\uFA21\\uFA23\\uFA24\\uFA27-\\uFA29]|[\\ud840-\\ud868][\\udc00-\\udfff]|\\ud869[\\udc00-\\uded6\\udf00-\\udfff]|[\\ud86a-\\ud86c][\\udc00-\\udfff]|\\ud86d[\\udc00-\\udf34\\udf40-\\udfff]|\\ud86e[\\udc00-\\udc1d]|[\\u3041-\\u3096]|[\\u30A1-\\u30FA]';

function tokenize(str, regex) {
  const words = [];
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(str)) !== null) {
    words.push(m[0]);
  }
  return words;
}

export function normalizeTextCase(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
}

/**
 * 复刻 Rspress 2.2.0 LocalProvider + PageSearcher 的本地检索链路（不含 UI 渲染）：
 * 1. FlexSearch 三个索引（英文 / CJK 单字 / 西里尔）各取 limit 个候选页合并去重；
 * 2. PageSearcher 用完整查询串做 title / toc.header / content 子串包含过滤。
 */
export function createLocalSearcher(pages) {
  const norm = pages.map((p, i) => ({
    ...p,
    id: p.routePath || `/__doc_${i}`,
    routePath: p.routePath || `/__doc_${i}`,
    normalizedContent: normalizeTextCase(p.content),
    headers: normalizeTextCase((p.toc || []).map((h) => h.text).join(' ')),
    normalizedTitle: normalizeTextCase(p.title),
  }));

  const baseOptions = {
    tokenize: 'full',
    document: { id: 'id', store: true, index: ['normalizedTitle', 'headers', 'normalizedContent'] },
    cache: 100,
  };
  const enIndex = new Document({ ...baseOptions, encoder: { maxlength: 64 } });
  const cjkIndex = new Document({
    ...baseOptions,
    encoder: { finalize: (str) => str.flatMap((s) => tokenize(s, new RegExp(CJK_REGEX_SOURCE, 'giu'))) },
  });
  const cyrIndex = new Document({
    ...baseOptions,
    encoder: { finalize: (str) => str.flatMap((s) => tokenize(s, /[\u0400-\u04FF]/g)) },
  });

  for (const item of norm) {
    enIndex.add(item.id, item);
    cjkIndex.add(item.id, item);
    cyrIndex.add(item.id, item);
  }

  return async function search(keyword, limit = 7) {
    const options = { enrich: true, limit, index: ['normalizedTitle', 'headers', 'normalizedContent'] };
    const results = await Promise.all([
      enIndex.searchAsync(keyword, options),
      cjkIndex.searchAsync(keyword, options),
      cyrIndex.searchAsync(keyword, options),
    ]);
    const seen = new Set();
    const hits = [];
    for (const perIndex of results) {
      for (const fieldResult of perIndex) {
        for (const resultItem of fieldResult.result) {
          const id = resultItem.id;
          if (seen.has(id)) continue;
          seen.add(id);
          const doc = resultItem.doc || norm.find((n) => n.id === id);
          if (doc) hits.push(doc);
        }
      }
    }

    const q = normalizeTextCase(keyword);
    const matched = hits.filter(
      (item) =>
        normalizeTextCase(item.title || '').includes(q) ||
        (item.toc || []).some((h) => normalizeTextCase(h.text).includes(q)) ||
        normalizeTextCase(item.content || '').includes(q),
    );

    // 按 Rspress PageSearcher 的真实行为生成 link：命中大纲或正文小节时带 `${routePath}#${header.id}` 锚点
    const defaultItems = [];
    for (const item of matched) {
      const toc = item.toc || [];
      const matchedHeader = toc.find((h) => normalizeTextCase(h.text).includes(q));
      const link = matchedHeader?.id ? `${item.routePath}#${matchedHeader.id}` : item.routePath;
      defaultItems.push({
        type: matchedHeader ? 'header' : 'content',
        title: item.title,
        header: matchedHeader ? matchedHeader.text : item.title,
        link,
        query: keyword,
        highlightInfoList: [],
      });
    }

    return {
      candidatePages: hits.length,
      defaultItems,
      results: matched.map((item) => ({
        title: item.title,
        routePath: item.routePath,
      })),
    };
  };
}

export function loadBuiltSearchIndex(root = process.cwd(), distName = 'doc_build') {
  const staticDir = path.join(root, distName, 'static');
  const files = fs.readdirSync(staticDir).filter((n) => /^search_index(?:\.[^.]+)*\.json$/.test(n));
  if (files.length !== 1) {
    throw new Error(`期望恰好 1 份搜索索引，实际找到 ${files.length} 份: ${files.join(', ')}`);
  }
  return JSON.parse(fs.readFileSync(path.join(staticDir, files[0]), 'utf8'));
}
