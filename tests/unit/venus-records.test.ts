import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { applySavePayload, checkPortalConsistency, writeCatalogAndDerived, resolvePageSourceAbsPath } from '../../scripts/portal-store.ts';
import { validateSavePayloadForKb } from '../../server/validate-content.ts';
import type { PortalCatalog } from '../../theme/portal-shared.ts';

const seed: PortalCatalog = {
  site: { icon: '📘', title: '测试库', subtitle: '', summary: '' },
  groups: [
    { id: 'guide', title: '指南', icon: '📄', dir: 'guide', showOnHome: true, items: [] },
    { id: 'venus', title: 'Venus 工作室', icon: '📚', dir: 'venus', showOnHome: true, items: [] },
    { id: 'market', title: '市场分析', icon: '📈', dir: 'market', showOnHome: true, items: [] },
    { id: 'market-cognition', title: '统一市场认知', icon: '🧭', dir: 'market/cognition', showOnHome: true, items: [] },
  ],
};
const body = (topic: string, state = '现行', extra = '') =>
  `- 类型：经验\n- 主题：${topic}\n- 状态：${state}\n- 来源：虚构测试记录\n${extra}\n\n测试正文。`;
const mergedBody = (topic: string, route: string) =>
  `- 类型：经验\n- 主题：${topic}\n- 状态：已合并\n- 来源：虚构测试记录\n- 转至：[保留页](${route})\n\n合并日期：2026-12-25。原因：同一主题。`;
const mergedSummary = '已合并，请查看保留页。';
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'venus-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeCatalogAndDerived(seed, root);
  return root;
}
const payload = (slug: string, title: string, content: string, groupId = 'venus') =>
  ({ kind: 'page', groupId, slug, title, content });
const validate = (root: string, p: ReturnType<typeof payload>) =>
  validateSavePayloadForKb({ payload: p, repoRoot: root, basePath: '/kb' });

test('Venus 允许现行经验原位更新、区分条件的待确认记录和项目档案', (t) => {
  const root = fixture(t);
  const p = payload('venus-exp-input', '输入处理', body('输入处理'));
  assert.equal(validate(root, p).valid, true);
  assert.equal(applySavePayload(p, root).route, '/venus/venus-exp-input');
  const edited = { ...p, title: '输入处理（更新标题）', content: body('输入处理', '待确认', '\n存在不同版本的做法。') };
  assert.equal(validate(root, edited).valid, true);
  applySavePayload(edited, root);
  const project = payload('venus-project-test', '测试项目', '- 类型：项目\n- 主题：测试项目\n- 状态：进行中\n- 来源：虚构测试记录\n\n## 历史时间线');
  assert.equal(validate(root, project).valid, true);
  applySavePayload(project, root);
  assert.deepEqual(checkPortalConsistency(root), []);
});

test('预检、真实写入与全库检查均拒绝不同 slug 下的重复主题或标题', (t) => {
  const root = fixture(t);
  applySavePayload(payload('venus-exp-input', '输入处理', body('输入处理')), root);
  const duplicate = payload('venus-exp-alias', '另一个输入处理', body('输入 处理'));
  assert.equal(validate(root, duplicate).valid, false);
  assert.throws(() => applySavePayload(duplicate, root), /重复主题/);
  assert.equal(fs.existsSync(path.join(root, 'docs/v1/venus/venus-exp-alias.md')), false);
  assert.throws(() => applySavePayload(payload('venus-exp-other', '输入－处理', body('另一问题')), root), /重复标题/);
  const distinct = payload('venus-exp-alias', '另一个输入处理', body('另一主题'));
  applySavePayload(distinct, root);
  const filename = path.join(root, 'docs/v1/venus/venus-exp-alias.md');
  fs.writeFileSync(filename, fs.readFileSync(filename, 'utf8').replace('另一主题', '输入处理'));
  assert.ok(checkPortalConsistency(root).some((e) => e.includes('重复主题')));
});

test('合并页保留旧路由但不能指向自己、已合并页或不存在的目标', (t) => {
  const root = fixture(t);
  applySavePayload(payload('venus-exp-input', '输入处理', body('输入处理')), root);
  const old = { ...payload('venus-exp-old', '旧术语', mergedBody('输入处理', '/venus/venus-exp-input')), summary: mergedSummary };
  assert.equal(validate(root, old).valid, true);
  assert.equal(applySavePayload(old, root).route, '/venus/venus-exp-old');
  assert.deepEqual(checkPortalConsistency(root), []);
  assert.throws(() => applySavePayload({...old, content: mergedBody('输入处理', '/venus/venus-exp-old')}, root), /合并目标/);
  assert.throws(() => applySavePayload({ ...payload('venus-exp-new', '新记录', mergedBody('新记录', '/venus/venus-exp-old')), summary: mergedSummary }, root), /合并目标/);
  assert.throws(() => applySavePayload({...old, content: mergedBody('输入处理', '/venus/venus-exp-missing')}, root), /合并目标/);
});

test('Venus 元信息和稳定路由保护，不影响已有普通分组', (t) => {
  const root = fixture(t);
  const missing = payload('venus-exp-bad', '缺少信息', '随手笔记');
  assert.equal(validate(root, missing).valid, false);
  assert.throws(() => applySavePayload(missing, root), /缺少首部字段/);
  assert.throws(() => applySavePayload(payload('ordinary', '普通', '指南', 'venus'), root), /Venus/);
  assert.throws(() => applySavePayload(payload('venus-exp-input', '输入', body('输入'), 'guide'), root), /Venus/);
  assert.equal(applySavePayload(payload('ordinary', '普通', '指南', 'guide'), root).route, '/guide/ordinary');
  assert.deepEqual(checkPortalConsistency(root), []);
});

test('合并入口必须删去旧正文并更新摘要，直接改源文件也会被发现', (t) => {
  const root = fixture(t);
  applySavePayload(payload('venus-exp-input', '输入处理', body('输入处理')), root);
  const prior = { ...payload('venus-exp-old', '旧术语', body('旧输入')), summary: '旧推荐：使用历史方案' };
  applySavePayload(prior, root);
  const merged = { ...prior, content: mergedBody('旧输入', '/venus/venus-exp-input'), summary: mergedSummary };
  const leftovers = { ...merged, content: merged.content + '\n\n## 旧推荐\n使用历史方案。' };
  assert.equal(validate(root, leftovers).valid, false);
  assert.throws(() => applySavePayload(leftovers, root), /不保留旧正文/);
  const stale = { ...merged, summary: prior.summary };
  assert.equal(validate(root, stale).valid, false);
  assert.throws(() => applySavePayload(stale, root), /合并页摘要/);
  assert.equal(validate(root, merged).valid, true);
  applySavePayload(merged, root);
  assert.deepEqual(checkPortalConsistency(root), []);
  const oldFile = path.join(root, 'docs/v1/venus/venus-exp-old.md');
  const clean = fs.readFileSync(oldFile, 'utf8');
  assert.ok(clean.includes('旧术语') && clean.includes('/venus/venus-exp-input'));
  assert.ok(!clean.includes('历史方案'));
  fs.writeFileSync(oldFile, clean + '\n历史方案。');
  assert.ok(checkPortalConsistency(root).some((e) => e.includes('不保留旧正文')));
  fs.writeFileSync(oldFile, clean.replace('description: "' + mergedSummary + '"', 'description: "旧推荐"'));
  assert.ok(checkPortalConsistency(root).some((e) => e.includes('合并页摘要')));
});

test('市场分析迁出为独立顶层分组后走普通页面规则，Venus 前缀与分组严格隔离', (t) => {
  const root = fixture(t);
  const p = payload('market-cohort-note', '成熟队列口径说明', '## 口径\n\n普通 Markdown 正文，不需要 Venus 四行元信息。', 'market-cognition');
  assert.equal(validate(root, p).valid, true);
  assert.equal(applySavePayload(p, root).route, '/market/cognition/market-cohort-note');
  assert.ok(fs.existsSync(path.join(root, 'docs/v1/market/cognition/market-cohort-note.md')));

  const legacyMarketType = payload('venus-exp-mkt', '市场类', '- 类型：市场分析\n- 主题：投放\n- 状态：现行\n- 来源：测试\n\n正文', 'venus');
  assert.equal(validate(root, legacyMarketType).valid, false);
  assert.throws(() => applySavePayload(legacyMarketType, root), /类型或状态不合法/);
  assert.throws(() => applySavePayload(payload('venus-market-legacy', '旧市场前缀', '正文', 'market'), root), /Venus/);
  assert.throws(() => applySavePayload(payload('venus-exp-in-mkt', 'Venus前缀进市场组', body('主题x'), 'market'), root), /Venus/);
  assert.throws(() => applySavePayload({ ...p, slug: 'ordinary-in-venus', groupId: 'venus' }, root), /Venus/);
  assert.throws(() => resolvePageSourceAbsPath(root, 'market/cognition/../../outside.md'), /非法/);
  assert.ok(resolvePageSourceAbsPath(root, 'market/cognition/sub/deep-note.md').endsWith(path.join('docs', 'v1', 'market', 'cognition', 'sub', 'deep-note.md')));
  assert.deepEqual(checkPortalConsistency(root), []);
});
