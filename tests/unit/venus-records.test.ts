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
    { id: 'venus-market', title: '市场分析', icon: '📊', dir: 'venus/market', showOnHome: false, items: [] },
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

test('市场分析使用真实子目录，按产品、渠道、时期保存且不能跨分组误写', (t) => {
  const root = fixture(t);
  const report = (slug: string, title: string, topic: string) =>
    payload(slug, title, `- 类型：市场分析\n- 主题：${topic}\n- 状态：现行\n- 来源：虚构测试\n\n测试投放分析。`, 'venus-market');
  const first = report('venus-market-demo-202611', '示例产品十一月投放', '示例产品/渠道甲/2026-11/投放效果');
  assert.equal(validate(root, first).valid, true);
  assert.equal(applySavePayload(first, root).route, '/venus/market/venus-market-demo-202611');
  assert.ok(fs.existsSync(path.join(root, 'docs/v1/venus/market/venus-market-demo-202611.md')));
  const second = report('venus-market-demo-202612', '示例产品十二月投放', '示例产品/渠道甲/2026-12/投放效果');
  assert.equal(validate(root, second).valid, true);
  applySavePayload(second, root);
  const priorDuplicate = { ...first, slug: 'venus-market-duplicate', title: '重复十一月' };
  assert.equal(validate(root, priorDuplicate).valid, false);
  assert.throws(() => applySavePayload(priorDuplicate, root), /重复主题/);
  assert.throws(() => applySavePayload({ ...first, groupId: 'venus' }, root), /Venus/);
  assert.throws(() => resolvePageSourceAbsPath(root, 'venus/market/../../outside.md'), /非法/);
  assert.deepEqual(checkPortalConsistency(root), []);
});
