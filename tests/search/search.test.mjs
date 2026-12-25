import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLocalSearcher, loadBuiltSearchIndex } from './harness.mjs';
import {
  mergeWithDefaultItems,
  normalizeSearchText,
  searchPagesByTokens,
  segmentQuery,
} from '../../theme/token-search.ts';
import { resolveKbBuildTarget } from '../../scripts/kb-dirs.ts';

const { base, outDir } = resolveKbBuildTarget();
const pages = loadBuiltSearchIndex(process.cwd(), outDir);

function toDefaultGroups(defaultItems) {
  return [
    {
      group: 'default',
      renderType: 'default',
      // 注意：这里保留 harness 从真实逻辑生成的带 #锚点 link，不做裸 routePath 抹平
      result: defaultItems,
    },
  ];
}

async function enhancedSearch(pages, query) {
  const defaultSearcher = createLocalSearcher(pages);
  const baseResult = await defaultSearcher(query, 7);
  const tokenItems = searchPagesByTokens(pages, query, 20);
  return mergeWithDefaultItems(tokenItems, toDefaultGroups(baseResult.defaultItems), 20);
}

describe(`Rspress 2.2.0 中文搜索回归（单版本，outDir=${outDir}, base=${base}）`, () => {
  it('前置条件：构建产物只有一份非 v2 搜索索引且含 TypeDoc 页面', () => {
    assert.ok(pages.length >= 10, `索引页数应 >= 10（outDir=${outDir}）`);
    assert.ok(pages.some((p) => p.routePath === '/api/classes/object-pool.ObjectPool'));
    assert.ok(!pages.some((p) => p.routePath === '/v2' || p.routePath.startsWith('/v2/')), '索引不应包含 v2 页面');
  });

  it('基线锚定：无空格中文短语与英文标识符默认可直接命中', async () => {
    const s1 = createLocalSearcher(pages);
    assert.ok((await s1('对象池')).results.length >= 3);
    assert.ok((await s1('GC 抖动')).results.length >= 2);
    assert.ok((await s1('forEachActive')).results.length >= 1);
    assert.ok((await s1('碰撞检测')).results.length >= 1);
  });

  it('基线复现：默认链路对空格分隔、缺空格、非连续相邻词漏召回（5 类全部锚定）', async () => {
    const s1 = createLocalSearcher(pages);
    // 若未来 Rspress 官方修复了这些项，断言失败即提示可以移除本地补丁钩子
    assert.equal((await s1('GC抖动')).results.length, 0);
    assert.equal((await s1('碰撞 检测')).results.length, 0);
    assert.equal((await s1('Phaser 对象池')).results.length, 0);
    assert.equal((await s1('对象池复用')).results.length, 0);
    assert.equal((await s1('弹幕 卡顿')).results.length, 0);
  });

  it('叠加分词钩子后：上述中文查询全部恢复命中', async () => {
    const cases = [
      { q: 'GC抖动', expectLinks: ['/guide/performance'] },
      { q: '碰撞 检测', expectLinks: ['/guide/performance'] },
      { q: '弹幕 卡顿', expectLinks: ['/guide/performance'] },
      { q: 'Phaser 对象池', expectLinks: ['/api/classes/object-pool.ObjectPool', '/components/demos'] },
      { q: '对象池复用', expectLinks: ['/components/object-pool'] },
    ];
    for (const c of cases) {
      const before = (await createLocalSearcher(pages)(c.q)).results;
      const after = await enhancedSearch(pages, c.q);
      console.log(`  [对比] "${c.q}" 默认=${before.length} 条 -> 叠加钩子=${after.length} 条`);
      assert.ok(after.length >= 1, `叠加钩子后 "${c.q}" 仍无结果`);

      for (const item of after) {
        const pagePath = item.link.split('#')[0];
        const page = pages.find((p) => pagePath === p.routePath);
        assert.ok(page, `结果链接 ${item.link} 不在当前搜索索引中（或断链）`);
        const tokens = segmentQuery(c.q);
        const hay = normalizeSearchText(`${page.title} ${(page.toc || []).map((h) => h.text).join(' ')} ${page.content}`);
        for (const t of tokens) {
          if (/^[a-z]$/.test(t)) continue; // 单字母词边界在单测里专项断言，这里只校验非单字母词元
          assert.ok(hay.includes(t), `返回页 ${item.link} 缺少词元 "${t}"`);
        }
      }
      assert.ok(
        c.expectLinks.some((expected) => after.some((item) => item.link.split('#')[0] === expected)),
        `"${c.q}" 结果未包含期望页面: ${JSON.stringify(after.map((x) => x.link))}`,
      );
    }
  });

  it('Venus 经验与历史查询能命中新知识空间且同页不重复', async () => {
    const after = await enhancedSearch(pages, 'Venus 历史');
    const routes = after.map((i) => i.link.split('#')[0]);
    assert.ok(routes.includes('/venus/venus-home'));
    assert.equal(new Set(routes).size, routes.length);
    const records = await enhancedSearch(pages, '冲突 维护');
    assert.ok(records.some((i) => i.link.split('#')[0] === '/venus/venus-maintenance'));
  });

  it('市场分析与投放效果能够定位到根级市场分析入口页', async () => {
    const after = await enhancedSearch(pages, '市场分析 投放效果');
    assert.ok(after.some((i) => i.link.split('#')[0] === '/market/market-home'), JSON.stringify(after.map((i) => i.link)));
  });

  it('默认结果带 #锚点 时合并后同一页面也只出现一次（防重复回归）', async () => {
    const after = await enhancedSearch(pages, '对象池');
    const pageKeys = after.map((item) => item.link.split('#')[0].replace(/\/+$/, '') || '/');
    assert.equal(new Set(pageKeys).size, pageKeys.length, `同一页面出现了多条结果: ${JSON.stringify(after.map((x) => x.link))}`);

    // 直接构造 token 裸路由与 default 锚点链接组合，确认去重函数本身生效
    const tokenItems = searchPagesByTokens(pages, '性能优化', 20);
    const syntheticDefault = [{
      group: 'default',
      renderType: 'default',
      result: tokenItems.slice(0, 3).map((t) => ({ ...t, link: `${t.link.split('#')[0]}#fake-section` })),
    }];
    const merged = mergeWithDefaultItems(tokenItems, syntheticDefault, 20);
    const keys = merged.map((x) => x.link.split('#')[0]);
    assert.equal(new Set(keys).size, keys.length);
  });

  it('叠加钩子后：已移除的 v2 内容与无关词均为零命中', async () => {
    assert.equal((await enhancedSearch(pages, 'WebGPU')).length, 0, 'WebGPU 仅原 v2 路线含此词，关闭 v2 后应为 0');
    assert.equal((await enhancedSearch(pages, '量子通信协议')).length, 0);
  });
});
