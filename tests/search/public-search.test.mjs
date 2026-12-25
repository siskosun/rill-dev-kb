import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { projectRoot } from '../../scripts/proc-utils.mjs';
import { resolveKbBuildTarget } from '../../scripts/kb-dirs.ts';
import { searchPagesByTokens } from '../../theme/token-search.ts';
import { createLocalSearcher, loadBuiltSearchIndex } from './harness.mjs';

const { outDir } = resolveKbBuildTarget();
const distDir = path.join(projectRoot, outDir);
const pages = loadBuiltSearchIndex(process.cwd(), outDir);

describe(`公开无市场变体搜索隔离（outDir=${outDir}）`, () => {
  it('公开版搜索索引不包含任何 /market 页面，市场内容词检索不到市场正文', async () => {
    assert.ok(pages.length > 5, '公开版索引页数应大于 5');
    assert.ok(pages.every((p) => typeof p.routePath !== 'string' || (p.routePath !== '/market' && !p.routePath.startsWith('/market/'))));
    const tokenHits = searchPagesByTokens(pages, '归因血缘 成熟队列', 50);
    assert.equal(tokenHits.filter((i) => i.link.startsWith('/market')).length, 0, '分词检索在公开版不应命中任何市场页面');
    const searcher = createLocalSearcher(pages);
    const s1 = await searcher('归因血缘');
    assert.equal(s1.results.filter((r) => String(r.link).includes('/market')).length, 0, '默认搜索在公开版不应命中市场页面');
  });

  it('公开版 llms.txt 与 llms-full.txt 不包含市场路由或正文', () => {
    const llms = fs.readFileSync(path.join(distDir, 'llms.txt'), 'utf8');
    assert.ok(!llms.includes('/market/'), 'llms.txt 不应出现 /market/ 链接');
    assert.ok(!llms.includes('游戏投放效果：归因口径与成熟队列'), 'llms.txt 不应包含市场页面标题');
    const full = fs.readFileSync(path.join(distDir, 'llms-full.txt'), 'utf8');
    assert.ok(!full.includes('归因血缘未闭合'), 'llms-full.txt 不应包含市场正文段落');
  });
});
