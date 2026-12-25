import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applySavePayload,
  checkPortalConsistency,
  loadCatalog,
  writeCatalogAndDerived,
} from '../../scripts/portal-store.ts';
import { validateSavePayloadForKb } from '../../server/validate-content.ts';
import { isVenusGroup, type PortalCatalog } from '../../theme/portal-shared.ts';
import { buildSidebarGroupsFromCatalog } from '../../theme/sidebar-tree.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const body = (topic: string) =>
  `- 类型：经验\n- 主题：${topic}\n- 状态：现行\n- 来源：虚构测试\n\n正文内容。`;

function mergedBody(topic: string, route: string) {
  return `- 类型：经验\n- 主题：${topic}\n- 状态：已合并\n- 来源：虚构测试\n- 转至：[保留页](${route})\n\n合并日期：2026-12-25。原因：归入专题子目录。`;
}
const mergedSummary = '已合并，请查看保留页。';

function fixture(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-venus-sub-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed: PortalCatalog = {
    site: { icon: '📘', title: '测试库', subtitle: '', summary: '' },
    groups: [
      { id: 'guide', title: '指南', icon: '📁', dir: 'guide', showOnHome: true, items: [] },
      { id: 'venus', title: 'Venus 工作室', icon: '📚', dir: 'venus', showOnHome: true, items: [] },
      { id: 'venus-social', title: '玩吧社交研究', icon: '💬', dir: 'venus/social', showOnHome: false, items: [] },
    ],
  };
  writeCatalogAndDerived(seed, dir);
  return dir;
}

test('Venus 子目录组支持 venus-exp 记录、跨子组一主题一页查重与跨层级已合并跳转', (t) => {
  const r = fixture(t);
  assert.equal(isVenusGroup({ id: 'venus', dir: 'venus' }), true);
  assert.equal(isVenusGroup({ id: 'venus-social', dir: 'venus/social' }), true);
  assert.equal(isVenusGroup({ id: 'market', dir: 'market' }), false);

  applySavePayload({ kind: 'page', groupId: 'venus', slug: 'venus-exp-input', title: '输入处理', content: body('输入处理') }, r);
  const pSocial = { kind: 'page', groupId: 'venus-social', slug: 'venus-exp-social-match', title: '社交匹配', summary: '匹配经验', content: body('社交匹配') };
  assert.equal(validateSavePayloadForKb({ payload: pSocial, repoRoot: r, basePath: '/kb' }).valid, true);
  assert.equal(applySavePayload(pSocial, r).route, '/venus/social/venus-exp-social-match');
  assert.ok(fs.existsSync(path.join(r, 'docs/v1/venus/social/venus-exp-social-match.md')));
  assert.deepEqual(checkPortalConsistency(r), []);

  // 跨根组与子组的主题查重仍生效
  const dup = { kind: 'page', groupId: 'venus-social', slug: 'venus-exp-alias', title: '另一个标题', content: body('输入 处理') };
  assert.equal(validateSavePayloadForKb({ payload: dup, repoRoot: r, basePath: '/kb' }).valid, false);
  assert.throws(() => applySavePayload(dup, r), /重复主题/);

  // 子目录组内同样禁止非 venus- 前缀 slug
  assert.throws(() => applySavePayload({ kind: 'page', groupId: 'venus-social', slug: 'plain-slug', title: '普通', content: body('普通') }, r), /Venus/);

  // 根目录合并页可指向子目录保留页
  const m1 = { kind: 'page', groupId: 'venus', slug: 'venus-exp-old-root', title: '旧社交术语', summary: mergedSummary, content: mergedBody('社交匹配', '/venus/social/venus-exp-social-match') };
  assert.equal(validateSavePayloadForKb({ payload: m1, repoRoot: r, basePath: '/kb' }).valid, true);
  applySavePayload(m1, r);

  // 子目录合并页也可指回根目录保留页
  const m2 = { kind: 'page', groupId: 'venus-social', slug: 'venus-exp-old-sub', title: '旧输入术语', summary: mergedSummary, content: mergedBody('旧输入术语', '/venus/venus-exp-input') };
  assert.equal(validateSavePayloadForKb({ payload: m2, repoRoot: r, basePath: '/kb' }).valid, true);
  applySavePayload(m2, r);
  assert.deepEqual(checkPortalConsistency(r), []);
});

test('真实 catalog：玩吧社交研究收纳指定 9 篇且顺序/路由/侧边栏父子正确，Venus 根组剩 3 篇', () => {
  const expectedSlugs = [
    'venus-exp-content-matching-first-play',
    'venus-exp-matching-density',
    'venus-exp-game-longevity',
    'venus-exp-turtle-soup-replay',
    'venus-exp-uno-participation',
    'venus-exp-game-role-transition',
    'venus-exp-new-tie-generation',
    'venus-exp-crossgame-pair',
    'venus-exp-voice-room-game-migration',
  ];
  const cat = loadCatalog(root);
  const venus = cat.groups.find((g) => g.id === 'venus')!;
  const social = cat.groups.find((g) => g.id === 'venus-social')!;
  assert.ok(social, '缺少 venus-social 分组');
  assert.equal(social.title, '玩吧社交研究');
  assert.equal(social.dir, 'venus/social');
  assert.deepEqual(venus.items.map((i) => (i.type === 'page' ? i.slug : '')), ['venus-home', 'venus-maintenance', 'venus-exp-skill-system-design']);
  assert.deepEqual(social.items.map((i) => (i.type === 'page' ? i.slug : '')), expectedSlugs);
  for (const item of social.items) {
    assert.equal(item.type, 'page');
    if (item.type === 'page') {
      assert.equal(item.file, `venus/social/${item.slug}.md`);
      assert.equal(item.route, `/venus/social/${item.slug}`);
      assert.ok(fs.existsSync(path.join(root, 'docs/v1', item.file)), `文件存在: ${item.file}`);
    }
  }
  assert.deepEqual(checkPortalConsistency(root), []);

  const tree = buildSidebarGroupsFromCatalog(cat);
  const venusNode = tree.find((g) => g.text.includes('Venus 工作室'))!;
  assert.equal(venusNode.link, '/venus/venus-home');
  assert.equal(venusNode.collapsed, true);
  const childGroups = venusNode.items.filter((i): i is (typeof venusNode) => 'items' in i);
  assert.deepEqual(childGroups.map((g) => g.text), ['💬 玩吧社交研究']);
  assert.equal(childGroups[0].link, '/venus/social/venus-exp-content-matching-first-play');
  assert.equal(childGroups[0].items.length, 9);
  assert.equal(childGroups[0].collapsed, false, '9 篇子组在展开 Venus 后默认展示列表');
});
