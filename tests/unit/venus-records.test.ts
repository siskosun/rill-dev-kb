import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { applySavePayload, checkPortalConsistency, writeCatalogAndDerived } from '../../scripts/portal-store.ts';
import { validateSavePayloadForKb } from '../../server/validate-content.ts';
import type { PortalCatalog } from '../../theme/portal-shared.ts';

const seed: PortalCatalog = {
  site: { icon: '📘', title: '测试库', subtitle: '', summary: '' },
  groups: [
    { id: 'guide', title: '指南', icon: '📄', dir: 'guide', showOnHome: true, items: [] },
    { id: 'venus', title: 'Venus 工作室', icon: '📚', dir: 'venus', showOnHome: true, items: [] },
  ],
};
const body = (topic: string, state = '现行', extra = '') =>
  `- 类型：经验\n- 主题：${topic}\n- 状态：${state}\n- 来源：虚构测试记录\n${extra}\n\n测试正文。`;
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
  const old = payload('venus-exp-old', '旧做法', body('输入处理', '已合并', '- 转至：[现行经验](/venus/venus-exp-input)'));
  assert.equal(validate(root, old).valid, true);
  assert.equal(applySavePayload(old, root).route, '/venus/venus-exp-old');
  assert.deepEqual(checkPortalConsistency(root), []);
  assert.throws(() => applySavePayload({...old, content: body('输入处理', '已合并', '- 转至：[自己](/venus/venus-exp-old)')}, root), /合并目标/);
  assert.throws(() => applySavePayload(payload('venus-exp-new', '新记录', body('新记录', '已合并', '- 转至：[旧](/venus/venus-exp-old)')), root), /合并目标/);
  assert.throws(() => applySavePayload({...old, content: body('输入处理', '已合并', '- 转至：[缺失](/venus/venus-exp-missing)')}, root), /合并目标/);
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
