import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  fallbackSegmentQuery,
  getCurrentVersionFromPath,
  mergeWithDefaultItems,
  searchPagesByTokens,
  segmentQuery,
  type SearchablePage,
} from '../../theme/token-search.ts';

const pages: SearchablePage[] = [
  {
    routePath: '/guide/performance',
    title: '性能优化与 GC 抖动治理',
    content: '弹幕游戏出现 GC 抖动的原因。本文讲碰撞检测开销与弹幕卡顿治理。',
    toc: [{ id: 'pengzhuang-jiance', text: '碰撞检测开销', depth: 2 }],
  },
  {
    routePath: '/components/object-pool',
    title: '对象池 ObjectPool',
    content: 'Phaser 游戏对象池组件，复用弹幕与粒子，降低 GC 频率。',
    toc: [{ id: 'api', text: '接口与边界', depth: 2 }],
  },
  {
    routePath: '/noise/phaser-only',
    title: 'Phaser 工程脚手架',
    content: '只介绍 Phaser 安装和脚手架目录，不含池化内容。',
    toc: [{ text: '安装', depth: 2 }],
  },
];

describe('token-search 分词与合并', () => {
  it('切词支持中英混排与中文无空格词', () => {
    assert.deepEqual(segmentQuery('GC抖动'), ['gc', '抖动']);
    assert.deepEqual(segmentQuery('Phaser 对象池'), ['phaser', '对象', '池']);
  });

  it('fallbackSegmentQuery 独立可用（无需 mock 全局 Intl）', () => {
    assert.deepEqual(fallbackSegmentQuery('GC 抖动'), ['gc', '抖', '动']);
    assert.deepEqual(fallbackSegmentQuery('Phaser对象池'), ['phaser', '对', '象', '池']);
    assert.deepEqual(fallbackSegmentQuery('   '), []);
  });

  it('支持空格分隔关键词与非连续词序（解决默认检索 0 命中）', () => {
    const r1 = searchPagesByTokens(pages, '碰撞 检测');
    assert.equal(r1.length, 1);
    assert.equal(r1[0].link, '/guide/performance#pengzhuang-jiance', '命中大纲小节时链接带小节锚点');

    const r2 = searchPagesByTokens(pages, 'GC抖动');
    assert.equal(r2.length, 1);

    const r3 = searchPagesByTokens(pages, '弹幕 卡顿');
    assert.equal(r3[0].link.startsWith('/guide/performance'), true);
  });

  it('坚持分词 AND：缺少任一词元的干扰页不混入结果', () => {
    const r = searchPagesByTokens(pages, 'Phaser 对象池');
    assert.equal(r.length, 1);
    assert.equal(r[0].link, '/components/object-pool');
  });

  it('单字母拉丁词元按词边界匹配：不误中普通英文单词内的字母', () => {
    const fixture: SearchablePage[] = [
      { routePath: '/has-c-var', title: '指针示例', content: 'ObjectPool 泛型实例：定义局部变量 c 并赋值：let c = 1; 模板类型 <T> 用法', toc: [] },
      { routePath: '/noise-english', title: 'ObjectPool 普通英文笔记', content: 'ObjectPool 的 content code context test const class token value', toc: [] },
    ];
    const r1 = searchPagesByTokens(fixture, 'C++');
    assert.deepEqual(r1.map((x) => x.link), ['/has-c-var'], "C++ 切出的 'c' 不应命中 content/class/context");

    const r2 = searchPagesByTokens(fixture, 'ObjectPool<T>');
    assert.deepEqual(r2.map((x) => x.link), ['/has-c-var'], "ObjectPool<T> 切出的 't' 不应命中 test/token 里的字母 t");
  });

  it('合并默认结果时按去锚点页面路径去重', () => {
    const tokenItems: ReturnType<typeof searchPagesByTokens> = [
      { type: 'content', title: 'A', header: 'A', link: '/guide/performance', query: 'q', highlightInfoList: [] },
    ];
    const merged = mergeWithDefaultItems(tokenItems, [
      {
        result: [
          { type: 'content', title: 'A', header: 'A#1', link: '/guide/performance#sec-1', query: 'q', highlightInfoList: [] },
          { type: 'content', title: 'B', header: 'B', link: '/guide/other/', query: 'q', highlightInfoList: [] },
          { type: 'content', title: 'B2', header: 'B2', link: '/guide/other#x', query: 'q', highlightInfoList: [] },
        ],
      },
    ]);
    assert.deepEqual(merged.map((x) => x.link), ['/guide/performance', '/guide/other/']);
  });

  it('页面内容更新后归一化缓存失效重算', () => {
    const mutablePage: SearchablePage = { routePath: '/mut', title: '可变页', content: '包含碰撞检测四字连续词', toc: [] };
    assert.equal(searchPagesByTokens([mutablePage], '碰撞检测').length, 1);
    mutablePage.content = '内容已改成无关说明文字';
    assert.equal(searchPagesByTokens([mutablePage], '碰撞检测').length, 0);
  });

  it('当前版本解析与 base 前缀兼容', () => {
    assert.equal(getCurrentVersionFromPath('/v2/guide/roadmap', '/', 'v1', ['v1', 'v2']), 'v2');
    assert.equal(getCurrentVersionFromPath('/guide/skills', '/', 'v1', ['v1', 'v2']), 'v1');
    assert.equal(getCurrentVersionFromPath('/kb/v2/', '/kb/', 'v1', ['v1', 'v2']), 'v2');
    assert.equal(getCurrentVersionFromPath('/kb/components/object-pool', '/kb/', 'v1', ['v1', 'v2']), 'v1');
  });
});
