import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildSidebarGroupsFromCatalog,
  type SidebarGroupNode,
} from '../../theme/sidebar-tree.ts';
import {
  paginateItems,
  renderPortalIndexMdx,
  shouldLimitHomeGroup,
  type PortalCatalog,
  type PortalPageItem,
} from '../../theme/portal-shared.ts';
import {
  applySavePayload,
  checkPortalConsistency,
  loadCatalog,
  readPageForEditor,
  resolvePageSourceAbsPath,
  writeCatalogAndDerived,
} from '../../scripts/portal-store.ts';
import { importDirectoryToCatalog } from '../../scripts/import-pages.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makePageGroup(id: string, dir: string, count = 0, title = id) {
  return {
    id,
    title,
    icon: '📁',
    dir,
    showOnHome: true,
    items: Array.from({ length: count }, (_, i) => ({
      type: 'page' as const,
      slug: `${id}-p${i}`,
      file: `${dir}/${id}-p${i}.md`,
      route: `/${dir}/${id}-p${i}`,
      title: `P${i}`,
      emoji: '📄',
      summary: '',
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    })),
  };
}

function isGroup(node: { text: string; link?: string } | SidebarGroupNode): node is SidebarGroupNode {
  return Array.isArray((node as SidebarGroupNode).items);
}

test('侧边栏按 dir 前缀自动父子嵌套：市场分析在根目录顶层并含四个子目录，Venus 下无市场子组', () => {
  const realCatalog = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'portal', 'catalog.json'), 'utf8'),
  ) as PortalCatalog;
  const tree = buildSidebarGroupsFromCatalog(realCatalog);
  const topTexts = tree.map((g) => g.text);
  assert.ok(topTexts.some((t) => t.includes('开发指南')));
  assert.ok(topTexts.some((t) => t.includes('Venus')));

  const venus = tree.find((g) => g.text.includes('Venus 工作室'))!;
  assert.equal(venus.collapsed, true, '含子目录组默认折叠');
  assert.equal(venus.link, '/venus/venus-home');
  assert.deepEqual(venus.items.filter(isGroup).map((g) => g.text), ['💬 玩吧社交研究'], 'Venus 下有玩吧社交研究子组且不含市场分析子目录组');

  const market = tree.find((g) => g.text.includes('市场分析'))!;
  assert.ok(market, '市场分析必须是根目录顶层组');
  assert.equal(market.link, '/market/market-home');
  assert.equal(market.collapsed, true, '含 4 个子目录默认折叠，点击组标题进主页并展开');
  assert.equal('link' in market.items[0] && market.items[0].link, '/market/market-home');
  const childGroups = market.items.filter(isGroup);
  assert.deepEqual(
    childGroups.map((g) => g.text),
    ['🧭 统一市场认知', '🗂️ 历史数据与经验', '🌍 资产复用与世界书', '🔌 数据接口与取数'],
    '四个子目录按 catalog 顺序挂载在市场分析下',
  );
  assert.ok(market.items.filter(isGroup).every((g) => typeof g.link === 'string' && g.link.startsWith('/market/')));

  const guide = tree.find((g) => g.text.includes('开发指南'))!;
  assert.equal(guide.collapsed, false, '7 篇且无子目录的开发指南保持展开');
  const links = tree.find((g) => g.text.includes('外部链接'))!;
  assert.equal('link' in links, false, '纯外链组没有组入口 link');
  assert.equal(links.collapsed, false);
});

test('侧边栏父子推导不依赖写死 group id，支持多级目录、最长前缀匹配与顺序无关', () => {
  const cat: PortalCatalog = {
    site: { icon: '📘', title: 'T', subtitle: '', summary: '' },
    groups: [
      makePageGroup('deep-x', 'venus/competitor/2026', 1, '2026 竞品'),
      makePageGroup('venus', 'venus', 2, 'Venus'),
      makePageGroup('comp-x', 'venus/competitor', 3, '竞品'),
      makePageGroup('big', 'notes', 11, '大目录'),
      { id: 'only-links', title: '纯链接', icon: '🔗', dir: null, showOnHome: true, items: [
        { type: 'link', id: 'l1', url: 'https://example.com', title: 'L', emoji: '🔗', summary: '', createdAt: '', updatedAt: '' },
      ] },
    ],
  };
  const tree = buildSidebarGroupsFromCatalog(cat);
  assert.deepEqual(tree.map((g) => g.text), ['📁 Venus', '📁 大目录', '🔗 纯链接']);
  const venus = tree[0];
  assert.equal(venus.items[0].text.startsWith('📄 P'), true);
  assert.equal(venus.items[2].text, '📁 竞品', '直属页面在前，子目录组追加在后');
  const comp = venus.items.filter(isGroup)[0];
  assert.equal(comp.text, '📁 竞品');
  assert.equal(comp.link, '/venus/competitor/comp-x-p0');
  assert.equal(comp.collapsed, true, '含子目录组的中间层默认折叠，避免多级全展开过长');
  assert.equal(comp.items[0] && !isGroup(comp.items[0]) ? comp.items[0].link : '', '/venus/competitor/comp-x-p0');
  assert.equal(comp.items.length, 4, '3 篇直属文档 + 1 个子组');
  const deep = comp.items.filter(isGroup)[0];
  assert.equal(deep.text, '📁 2026 竞品');
  assert.equal(deep.link, '/venus/competitor/2026/deep-x-p0');

  assert.equal(tree[1].collapsed, true, '>10 篇自动折叠');
  assert.equal('link' in tree[2], false);
});

test('resolvePageSourceAbsPath 支持任意多级小写目录并拒绝越界与非法字符', () => {
  assert.ok(resolvePageSourceAbsPath(projectRoot, 'guide/a.md').endsWith(path.join('docs', 'v1', 'guide', 'a.md')));
  assert.ok(resolvePageSourceAbsPath(projectRoot, 'market/cognition/a.md').includes(`market${path.sep}cognition`));
  assert.ok(resolvePageSourceAbsPath(projectRoot, 'a/b/c/d-x.mdx').includes('d-x.mdx'));
  for (const bad of [
    '../outside.md',
    'guide/../../outside.md',
    'guide/sub/../../../outside.md',
    '/abs/a.md',
    'guide//a.md',
    'guide/../a.md',
    'Guide/a.md',
    'guide/Sub/a.md',
    'guide/.hidden/a.md',
    'guide/_private/a.md',
    'guide/a.txt',
    'guide/a.md.bak',
    '',
  ]) {
    assert.throws(() => resolvePageSourceAbsPath(projectRoot, bad), /非法|越界/, `应拒绝 ${bad}`);
  }
});

test('主页限量规则：子目录组或超 8 篇组用 limit=6，普通小组不变，分页边界正确', () => {
  const small = makePageGroup('guide', 'guide', 7, '开发指南');
  const catSmall: PortalCatalog = {
    site: { icon: '📘', title: 'T', subtitle: '', summary: '' },
    groups: [small],
  };
  assert.equal(shouldLimitHomeGroup(catSmall, small), false);
  assert.ok(renderPortalIndexMdx(catSmall).includes('<PortalGroupGrid groupId="guide" />'));

  const big = makePageGroup('guide', 'guide', 9, '开发指南');
  const venus = makePageGroup('venus', 'venus', 2, 'Venus');
  const market = { ...makePageGroup('mkt', 'venus/notes', 1, '子目录'), showOnHome: false };
  const catBig: PortalCatalog = {
    site: { icon: '📘', title: 'T', subtitle: '', summary: '' },
    groups: [big, venus, market],
  };
  assert.equal(shouldLimitHomeGroup(catBig, big), true);
  assert.equal(shouldLimitHomeGroup(catBig, venus), true, '有子目录的组即使篇数少也启用预览上限');
  const mdx = renderPortalIndexMdx(catBig);
  assert.ok(mdx.includes('<PortalGroupGrid groupId="guide" limit={6} />'));
  assert.ok(mdx.includes('<PortalGroupGrid groupId="venus" limit={6} />'));
  assert.ok(!mdx.includes('groupId="mkt"'), 'showOnHome=false 不输出到主页');

  const items = Array.from({ length: 123 }, (_, i) => i);
  assert.equal(paginateItems(items, 0).pageItems.length, 50);
  assert.equal(paginateItems(items, 2).pageItems.length, 23);
  assert.equal(paginateItems(items, 99).pageIndex, 2, '超页码收敛到最后一页');
  assert.equal(paginateItems(items, -3).pageIndex, 0, '负数页码收敛到 0');
  assert.equal(paginateItems([], 5).totalPages, 1);
  assert.deepEqual(paginateItems([], 5).pageItems, []);
});

const venusBody = (topic: string, extra = '') =>
  `- 类型：经验\n- 主题：${topic}\n- 状态：现行\n- 来源：导入测试\n${extra}\n\n记录正文。`;

function importFixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-import-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed: PortalCatalog = {
    site: { icon: '📘', title: '测试库', subtitle: '', summary: '' },
    groups: [
      { id: 'guide', title: '指南', icon: '📁', dir: 'guide', showOnHome: true, items: [] },
      { id: 'notes', title: '笔记', icon: '📁', dir: 'notes', showOnHome: true, items: [] },
      { id: 'venus', title: 'Venus 工作室', icon: '📚', dir: 'venus', showOnHome: true, items: [] },
      { id: 'market-cognition', title: '统一市场认知', icon: '🧭', dir: 'market/cognition', showOnHome: true, items: [] },
      { id: 'links', title: '外链', icon: '🔗', dir: null, showOnHome: true, items: [] },
    ],
  };
  writeCatalogAndDerived(seed, root);
  applySavePayload({
    kind: 'page',
    groupId: 'guide',
    slug: 'existing-note',
    title: '已有指南',
    content: '## 正文\n\n已有内容。\n',
  }, root);
  applySavePayload({
    kind: 'page',
    groupId: 'venus',
    slug: 'venus-exp-existing',
    title: '输入处理',
    content: venusBody('输入处理'),
  }, root);
  assert.deepEqual(checkPortalConsistency(root), []);
  return root;
}

function snapshotRepoBytes(root: string) {
  const out = new Map<string, Buffer>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(root, full).replace(/\\/g, '/'), fs.readFileSync(full));
    }
  };
  walk(path.join(root, 'portal'));
  walk(path.join(root, 'docs'));
  return out;
}

function assertBytesEqual(before: Map<string, Buffer>, after: Map<string, Buffer>, label: string) {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${label}：文件集合不应变化`);
  for (const [k, v] of before) {
    assert.equal(after.get(k)?.equals(v), true, `${label}：${k} 字节不应变化`);
  }
}

test('import：普通导入保留原文件字节、支持 .mdx 与多级目录、幂等 noop，CLI 同步可用', (t) => {
  const root = importFixture(t);
  const mdContent = '---\ntitle: "阿尔法笔记"\ndescription: "摘要 A"\n---\n\n## 正文\n\n阿尔法正文。\n';
  const mdxContent = '---\r\ndescription: "摘要 B"\r\n---\r\n\r\n# 贝塔标题\r\n\r\n贝塔正文。\r\n';
  fs.writeFileSync(path.join(root, 'docs/v1/guide/alpha-note.md'), mdContent, 'utf8');
  fs.writeFileSync(path.join(root, 'docs/v1/guide/beta-note.mdx'), mdxContent, 'utf8');
  const rawMdBefore = fs.readFileSync(path.join(root, 'docs/v1/guide/alpha-note.md'));
  const rawMdxBefore = fs.readFileSync(path.join(root, 'docs/v1/guide/beta-note.mdx'));
  const beforeDry = snapshotRepoBytes(root);

  const dry = importDirectoryToCatalog({ root, groupId: 'guide', dryRun: true });
  assert.equal(dry.ok, true, dry.message);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.imported.length, 2);
  assertBytesEqual(beforeDry, snapshotRepoBytes(root), 'dry-run 不能写任何文件');

  const real = importDirectoryToCatalog({ root, groupId: 'guide' });
  assert.equal(real.ok, true, JSON.stringify(real.errors));
  assert.equal(real.imported.length, 2);
  assert.equal(real.skipped.length, 0);
  assert.equal(fs.readFileSync(path.join(root, 'docs/v1/guide/alpha-note.md')).equals(rawMdBefore), true, '.md 原字节不变');
  assert.equal(fs.readFileSync(path.join(root, 'docs/v1/guide/beta-note.mdx')).equals(rawMdxBefore), true, '.mdx 原字节不变');
  assert.deepEqual(checkPortalConsistency(root), []);
  const betaInCat = loadCatalog(root).groups.find((g) => g.id === 'guide')!.items.find(
    (i): i is PortalPageItem => i.type === 'page' && i.slug === 'beta-note',
  )!;
  assert.equal(betaInCat.title, '贝塔标题', '无 frontmatter title 时取首个 H1');
  assert.equal(betaInCat.file, 'guide/beta-note.mdx', '.mdx 后缀写入 catalog file');
  assert.equal(readPageForEditor('guide', 'beta-note', root).isMdx, true);
  assert.ok(readPageForEditor('guide', 'beta-note', root).content.includes('贝塔正文'));
  assert.ok(readPageForEditor('guide', 'alpha-note', root).content.includes('阿尔法正文'));
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'docs/v1/guide/_meta.json'), 'utf8')) as string[];
  assert.ok(meta.includes('alpha-note') && meta.includes('beta-note'));

  const again = importDirectoryToCatalog({ root, groupId: 'guide' });
  assert.equal(again.ok, true);
  assert.equal(again.noop, true);
  assert.equal(again.imported.length, 0);

  // 多级子目录 group 的 CLI 导入（--dir + --root + --json；非 Venus 目录走普通 slug）
  fs.mkdirSync(path.join(root, 'docs/v1/guide/advanced'), { recursive: true });
  const catWithChild = loadCatalog(root);
  catWithChild.groups.push({
    id: 'guide-advanced', title: '进阶指南', icon: '🧭', dir: 'guide/advanced', showOnHome: false, items: [],
  });
  writeCatalogAndDerived(catWithChild, root);
  fs.writeFileSync(path.join(root, 'docs/v1/guide/advanced/comp-a.md'), '---\ntitle: 进阶专题甲\n---\n\n普通正文。\n', 'utf8');
  const cliOut = execFileSync(process.execPath, [
    path.join(projectRoot, 'scripts/portal.mjs'), 'import', '--dir', 'guide/advanced', '--root', root, '--json',
  ], { encoding: 'utf8' });
  const cliRes = JSON.parse(cliOut);
  assert.equal(cliRes.ok, true, JSON.stringify(cliRes));
  assert.equal(cliRes.imported.length, 1);
  assert.equal(cliRes.imported[0].route, '/guide/advanced/comp-a');
  assert.deepEqual(checkPortalConsistency(root), []);
});

test('import：默认整批事务遇错全不写；partial 只导通过项并保留原字节', (t) => {
  const root = importFixture(t);
  fs.writeFileSync(path.join(root, 'docs/v1/guide/good-one.md'), '---\ntitle: 好页面\n---\n\n正文。\n');
  fs.writeFileSync(path.join(root, 'docs/v1/guide/Bad_Name.md'), '---\ntitle: 坏文件名\n---\n\n正文。\n');
  fs.writeFileSync(path.join(root, 'docs/v1/guide/twin.md'), '正文');
  fs.writeFileSync(path.join(root, 'docs/v1/guide/twin.mdx'), '正文');
  const before = snapshotRepoBytes(root);

  const allOrNothing = importDirectoryToCatalog({ root, groupId: 'guide' });
  assert.equal(allOrNothing.ok, false);
  assert.equal(allOrNothing.imported.length, 0);
  assert.equal(allOrNothing.skipped.length, 3);
  assertBytesEqual(before, snapshotRepoBytes(root), '非 partial 失败必须整批不写');

  const partial = importDirectoryToCatalog({ root, groupId: 'guide', partial: true });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.imported.map((i) => i.slug), ['good-one']);
  assert.equal(partial.skipped.length, 3);
  const remaining = checkPortalConsistency(root);
  assert.equal(remaining.length, 3, '仅剩下 3 个被跳过文件的未登记提示');
  assert.ok(remaining.every((p) => p.includes('未登记进 portal/catalog.json')));
  assert.equal(fs.existsSync(path.join(root, 'docs/v1/guide/twin.mdx')), true);
});

test('import：完整执行 Venus 一主题一页/元信息/已合并/跨组前缀规则且不破坏基线', (t) => {
  const root = importFixture(t);
  fs.writeFileSync(path.join(root, 'docs/v1/venus/venus-exp-dup.md'), `---\ntitle: 另一个名字\n---\n\n${venusBody('输入 处理')}`, 'utf8');
  fs.writeFileSync(path.join(root, 'docs/v1/venus/venus-exp-badstate.md'), '---\ntitle: 坏状态\n---\n\n- 类型：经验\n- 主题：坏状态主题\n- 状态：随便\n- 来源：测试\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/v1/venus/venus-exp-ok.md'), `---\ntitle: 新主题记录\ndescription: 新主题摘要\n---\n\n${venusBody('全新主题')}`, 'utf8');
  fs.writeFileSync(path.join(root, 'docs/v1/venus/venus-exp-nohead.md'), '---\ntitle: 缺元信息\n---\n\n普通段落没有四行字段。\n', 'utf8');

  const before = snapshotRepoBytes(root);
  const strictRes = importDirectoryToCatalog({ root, groupId: 'venus' });
  assert.equal(strictRes.ok, false);
  assertBytesEqual(before, snapshotRepoBytes(root), 'Venus 校验失败整批不动');
  const allReasons = strictRes.skipped.flatMap((s) => s.reasons).join('\n');
  assert.ok(allReasons.includes('重复主题') || allReasons.includes('重复标题'), allReasons);
  assert.ok(allReasons.includes('状态不合法'), allReasons);
  assert.ok(allReasons.includes('缺少首部字段'), allReasons);

  const okMdBytes = fs.readFileSync(path.join(root, 'docs/v1/venus/venus-exp-ok.md'));
  const partial = importDirectoryToCatalog({ root, groupId: 'venus', partial: true });
  assert.equal(partial.ok, true, JSON.stringify(partial.errors));
  assert.deepEqual(partial.imported.map((i) => i.slug), ['venus-exp-ok']);
  assert.equal(partial.imported[0].route, '/venus/venus-exp-ok');
  assert.equal(fs.readFileSync(path.join(root, 'docs/v1/venus/venus-exp-ok.md')).equals(okMdBytes), true, 'Venus 原文件字节不被重写');

  // Venus 前缀不能进 market 分组；market 分组普通 slug 正常导入且不要求 Venus 四行元信息
  fs.mkdirSync(path.join(root, 'docs/v1/market/cognition'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/v1/market/cognition/venus-exp-cross.md'), `---\ntitle: 跨组\n---\n\n${venusBody('跨组主题')}`, 'utf8');
  fs.writeFileSync(path.join(root, 'docs/v1/market/cognition/market-normal-note.md'), '---\ntitle: 市场普通页\n---\n\n普通正文。\n', 'utf8');
  const crossRes = importDirectoryToCatalog({ root, groupId: 'market-cognition' });
  assert.equal(crossRes.ok, false);
  assert.ok(crossRes.skipped.some((s) => s.reasons.join('').includes('Venus')));
  const mktPartial = importDirectoryToCatalog({ root, groupId: 'market-cognition', partial: true });
  assert.equal(mktPartial.ok, true);
  assert.deepEqual(mktPartial.imported.map((i) => i.slug), ['market-normal-note']);
  assert.equal(mktPartial.imported[0].route, '/market/cognition/market-normal-note');

  // 非 Venus 组拒绝 Venus slug 前缀
  fs.writeFileSync(path.join(root, 'docs/v1/notes/venus-exp-in-notes.md'), '正文');
  const inNotes = importDirectoryToCatalog({ root, groupId: 'notes' });
  assert.equal(inNotes.ok, false);
  assert.ok(inNotes.skipped[0].reasons.join('').includes('Venus'));

  // 纯外链组拒绝导入
  const linkGroupRes = importDirectoryToCatalog({ root, groupId: 'links' });
  assert.equal(linkGroupRes.ok, false);
  assert.ok(linkGroupRes.errors.join('').includes('纯外部链接'));
});

test('import：基线非可修复漂移拒绝导入；跨组 slug 占用不搬走已有页面', (t) => {
  const root = importFixture(t);
  fs.writeFileSync(path.join(root, 'docs/v1/notes/existing-note.md'), '---\ntitle: 同名不同组\n---\n\n新文件正文。\n');
  const before = snapshotRepoBytes(root);
  const crossSlug = importDirectoryToCatalog({ root, groupId: 'notes' });
  assert.equal(crossSlug.ok, false, '其它组已占用同 slug 时默认整批不导');
  assert.ok(crossSlug.skipped[0].reasons.join('').includes('slug 已被分组'));
  assertBytesEqual(before, snapshotRepoBytes(root), '失败时绝不移动或覆盖已有分组页面');
  assert.equal(loadCatalog(root).groups.find((g) => g.id === 'guide')!.items.some((i) => i.type === 'page' && i.slug === 'existing-note'), true);

  // 构造非可修复基线漂移：catalog 登记了不存在的文件
  const dirty = loadCatalog(root);
  dirty.groups.find((g) => g.id === 'notes')!.items.push({
    type: 'page', slug: 'ghost', file: 'notes/ghost.md', route: '/notes/ghost', title: '幽灵', emoji: '📄', summary: '', createdAt: '', updatedAt: '',
  });
  writeCatalogAndDerived(dirty, root);
  fs.writeFileSync(path.join(root, 'docs/v1/guide/new-after-dirty.md'), '正文');
  const dirtyBefore = snapshotRepoBytes(root);
  const res = importDirectoryToCatalog({ root, groupId: 'guide' });
  assert.equal(res.ok, false);
  assert.ok(res.errors.join('').includes('页面文件不存在'));
  const dirtyAfter = snapshotRepoBytes(root);
  for (const [k, v] of dirtyBefore) assert.equal(dirtyAfter.get(k)?.equals(v), true, `${k} 未被修改`);
  assert.equal(dirtyAfter.size, dirtyBefore.size, '不新增 catalog 或派生改动');
});
