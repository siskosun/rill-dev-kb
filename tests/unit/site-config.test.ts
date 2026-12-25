import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('站点外观与版本配置约束', () => {
  it('站名为巴吉度知识库，multiVersion 已关闭且 docs/v2 已移除', () => {
    const cfg = fs.readFileSync(path.join(root, 'rspress.config.ts'), 'utf8');
    assert.ok(cfg.includes("title: '巴吉度知识库'"), 'rspress.config.ts title 未更新');
    assert.ok(cfg.includes("versions: ['v1']"), 'multiVersion 版本列表只能有 v1');
    assert.ok(!cfg.includes("'v2'") && !cfg.includes('"v2"'), '配置中不得出现 v2 版本');
    assert.ok(cfg.includes('versioned: false'), 'search.versioned 应为 false');
    assert.equal(fs.existsSync(path.join(root, 'docs', 'v2')), false, 'docs/v2 目录应已删除');
  });

  it('开发指南分组最上方是置顶文档且派生 _meta.json 同步置顶', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, 'portal', 'catalog.json'), 'utf8'));
    assert.equal(catalog.site.title, '巴吉度知识库');
    const guide = catalog.groups.find((g: { id: string }) => g.id === 'guide');
    assert.ok(guide, '缺少开发指南分组');
    assert.equal(guide.items[0].type, 'page');
    assert.equal(guide.items[0].title, '置顶文档');
    assert.equal(guide.items[0].slug, 'pinned-docs');
    assert.equal(guide.items[1].type, 'page');
    assert.equal(guide.items[1].title, '大模型相处指南（志超版）');
    assert.equal(guide.items[1].slug, 'llm-guide-zhichao');
    assert.notEqual(guide.items[1].emoji, '📌', 'emoji should not stay pin');
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'v1', 'guide', '_meta.json'), 'utf8'));
    assert.equal(meta[0], 'pinned-docs');
    assert.equal(meta[1], 'llm-guide-zhichao');
  });

  it('置顶文档正文包含三篇飞书文档的精确链接', () => {
    const md = fs.readFileSync(path.join(root, 'docs', 'v1', 'guide', 'pinned-docs.md'), 'utf8');
    assert.ok(md.includes('[大模型相处指南（志超版）](/guide/llm-guide-zhichao)'), '缺少置顶页: 大模型相处指南（志超版）');
    assert.ok(md.includes('[vibe工程踩坑心得](https://moqipobing.feishu.cn/wiki/BZh5wQzfbiTM1WkJfJRc8DPrn8f)'), '缺少飞书链接: vibe工程踩坑心得');
    assert.ok(md.includes('[玩吧游戏选品与研发策略](https://moqipobing.feishu.cn/docx/AVCDdfX1zo8PqFxGfrhcdJOwnHz)'), '缺少飞书链接: 玩吧游戏选品与研发策略');
    assert.ok(md.includes('[AI原生互动玩法工程规范](https://moqipobing.feishu.cn/docx/DjuBdftpCogIuaxPsQDcJvE5nu4)'), '缺少飞书链接: AI原生互动玩法工程规范');
  });

  it('大模型相处指南（志超版）页面已建且正文暂为占位', () => {
    const md = fs.readFileSync(path.join(root, 'docs', 'v1', 'guide', 'llm-guide-zhichao.md'), 'utf8');
    assert.ok(md.includes('title: "大模型相处指南（志超版）"'), '页面标题不正确');
    assert.ok(md.includes('正文待补充。'), '占位正文缺失');
  });
});
