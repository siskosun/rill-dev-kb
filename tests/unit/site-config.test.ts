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

  it('大模型相处指南（志超版）页面包含交流语气、技能分享与三个 zip 附件', () => {
    const md = fs.readFileSync(path.join(root, 'docs', 'v1', 'guide', 'llm-guide-zhichao.md'), 'utf8');
    assert.ok(md.includes('title: "大模型相处指南（志超版）"'), '页面标题不正确');
    assert.ok(md.includes('交流语气') && md.includes('技能分享'), '缺少交流语气或技能分享章节');
    assert.ok(!md.includes('正文待补充'), '占位正文应已替换为正式内容');
    assert.ok(md.includes('game-compass-v1.0.0.zip') && md.includes('product-investment-gate-v1.0.0.zip') && md.includes('venus-recall-v1.0.0.zip'), '缺少技能 zip 下载链接');
    for (const name of ['game-compass-v1.0.0.zip', 'product-investment-gate-v1.0.0.zip', 'venus-recall-v1.0.0.zip']) {
      const zipPath = path.join(root, 'docs', 'public', 'skills', name);
      assert.ok(fs.existsSync(zipPath) && fs.statSync(zipPath).size > 1000, `zip 文件缺失或为空: ${name}`);
    }
  });

  it('置顶文档底部包含接入OneDev的提示词完整原文代码块且位于四篇链接之后', () => {
    const md = fs.readFileSync(path.join(root, 'docs', 'v1', 'guide', 'pinned-docs.md'), 'utf8');
    assert.ok(!md.includes('OpeDev'), '标题不得残留 OpeDev 错误拼写');
    const linkIdx = md.indexOf('https://moqipobing.feishu.cn/docx/DjuBdftpCogIuaxPsQDcJvE5nu4)');
    const sectionIdx = md.indexOf('接入OneDev的提示词');
    assert.ok(linkIdx >= 0 && sectionIdx > linkIdx, '提示词章节应位于原有飞书链接之后');
    const fenceStart = md.indexOf('```text\n', sectionIdx);
    const fenceEnd = md.indexOf('\n```', fenceStart + 8);
    assert.ok(fenceStart > sectionIdx && fenceEnd > fenceStart, '提示词应放在 text 代码块内以提供一键复制');
    const prompt = md.slice(fenceStart + '```text\n'.length, fenceEnd);
    const mustInclude = [
      '在当前本机完成 OneDev 的 Codex 客户端配置，使我可以在 Codex 中操作 OneDev 的项目、Issue、PR 和 CI。',
      '目标服务器：https://onedev.wbgameshelf.dynv6.net',
      '官方仓库：https://code.onedev.io/onedev/tod',
      '官方文档：https://docs.onedev.io/tutorials/ai/working-with-tod-and-skills',
      '执行要求：\n1. ',
      '\n2. 在 Codex 用户级目录安装或更新全部官方八个 Skills',
      '\n3. 核验现有 TOD 配置和认证状态。',
      '\n4. 如果尚未认证，使用最少的人工操作完成首次飞书 SSO 登录',
      '\n5. 除必要的人工身份认证外，自主执行，无需逐步确认。',
      '验收标准：',
      '- tod version 返回兼容的最新正式版；',
      '- 脱敏核验生效的服务器地址；',
      '- tod get-login-name 成功返回正确用户；',
      '- tod project list 能读取已授权项目；',
      '- 确认八个官方 Skills 均完整安装在 Codex 可识别的目录。',
    ];
    for (const s of mustInclude) assert.ok(prompt.includes(s), '提示词缺少片段: ' + s.slice(0, 40));
    assert.ok(prompt.trim().endsWith('若需重启 Codex 才能加载技能，明确说明。'), '提示词结尾不完整');
  });
});
