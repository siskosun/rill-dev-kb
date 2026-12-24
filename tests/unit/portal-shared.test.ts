import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  derivePortalFiles,
  extractBodyForEditor,
  formatRelativeUpdate,
  renderGroupMetaJson,
  renderPageMarkdown,
  upsertLinkInCatalog,
  upsertPageInCatalog,
  validateHttpUrl,
  validateSlug,
  type PortalCatalog,
} from '../../theme/portal-shared.ts';

const baseCatalog: PortalCatalog = {
  site: { icon: '📘', title: '测试库', subtitle: '副标题', summary: '摘要文本' },
  groups: [
    {
      id: 'guide',
      title: '开发指南',
      icon: '📁',
      dir: 'guide',
      showOnHome: true,
      items: [],
    },
    {
      id: 'links',
      title: '外部链接',
      icon: '🔗',
      dir: null,
      showOnHome: true,
      items: [],
    },
  ],
};

describe('portal-shared 门户配置与编辑校验', () => {
  it('slug 校验拒绝路径穿越与非法字符', () => {
    assert.equal(validateSlug('sdk-v2-quickstart'), 'sdk-v2-quickstart');
    for (const bad of ['../etc', 'a/b', 'Abc', 'has space', '', '-lead', 'a_b']) {
      assert.throws(() => validateSlug(bad));
    }
  });

  it('外部链接只允许 http/https，拒绝 javascript: 与伪协议', () => {
    assert.equal(validateHttpUrl('https://phaser.io'), 'https://phaser.io/');
    assert.throws(() => validateHttpUrl('javascript:alert(1)'));
    assert.throws(() => validateHttpUrl('ftp://example.com'));
    assert.throws(() => validateHttpUrl('not-a-url'));
  });

  it('新增页面写入分组并生成正确 route/file；同 slug 跨组为移动分组', () => {
    const r1 = upsertPageInCatalog(baseCatalog, {
      groupId: 'guide',
      slug: 'hello',
      title: '你好',
      emoji: '📄',
      summary: '介绍',
      nowIso: '2026-12-24T10:00:00.000Z',
    });
    assert.equal(r1.item.file, 'guide/hello.md');
    assert.equal(r1.item.route, '/guide/hello');
    assert.equal(baseCatalog.groups[0].items.length, 0, '不可变返回不应修改入参');

    // 同 slug 移到另一个有目录的分组（或跨组移动到 guide）
    const { catalog: withSdk } = upsertPageInCatalog(r1.catalog, {
      groupId: 'guide',
      slug: 'sdk-index',
      title: 'SDK',
      nowIso: '2026-12-24T11:00:00.000Z',
      newGroup: { id: 'sdk', title: 'SDK 文档', dir: 'sdk' },
    });
    assert.equal(withSdk.groups.length, 3);

    // 更新已有页面保留 createdAt 与扩展名
    const updated = upsertPageInCatalog(withSdk, {
      groupId: 'guide',
      slug: 'hello',
      title: '新标题',
      nowIso: '2026-12-25T11:00:00.000Z',
    });
    const item = updated.catalog.groups[0].items.find((i) => i.type === 'page' && i.slug === 'hello');
    assert.ok(item && item.type === 'page');
    assert.equal(item.createdAt, '2026-12-24T10:00:00.000Z');
    assert.equal(item.updatedAt, '2026-12-25T11:00:00.000Z');
  });

  it('拒绝往纯外链分组放正文页面', () => {
    assert.throws(() =>
      upsertPageInCatalog(baseCatalog, {
        groupId: 'links',
        slug: 'bad-page',
        title: '错误分组',
      }),
    );
  });

  it('同分组同 URL 外链 upsert 去重', () => {
    const r1 = upsertLinkInCatalog(baseCatalog, { groupId: 'links', title: 'A', url: 'https://a.example/' });
    const r2 = upsertLinkInCatalog(r1.catalog, { groupId: 'links', title: 'B', url: 'https://a.example/' });
    const items = r2.catalog.groups.find((g) => g.id === 'links')!.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'B');
  });

  it('Markdown 序列化与回填往返无损且转义特殊字符', () => {
    const body = '## 说明\n\n正文第一行。\n\n- [官网](https://phaser.io)\n';
    const md = renderPageMarkdown({ title: '带"引号"标题', summary: '摘要: 含冒号' }, body);
    assert.ok(md.startsWith('---\ntitle: "带\\"引号\\"标题"'));
    assert.equal(extractBodyForEditor(md), body.trim() + '\n');

    const ssgMd = `> For AI agents: the complete documentation index is available at /llms.txt.\n\n# 标题\n\n${body}`;
    assert.equal(extractBodyForEditor(ssgMd), body.trim() + '\n');
  });

  it('派生文件覆盖主页与有目录分组 _meta.json（不含纯外链组）', () => {
    const { catalog } = upsertPageInCatalog(baseCatalog, {
      groupId: 'guide',
      slug: 'p1',
      title: 'P1',
    });
    const files = derivePortalFiles(catalog);
    const paths = files.map((f) => f.path);
    assert.deepEqual(paths, ['docs/v1/index.mdx', 'docs/v1/guide/_meta.json']);
    assert.equal(renderGroupMetaJson(catalog.groups[0]), '[\n  "p1"\n]\n');
    assert.ok(files[0].content.includes('<PortalGroupGrid groupId="guide" />'));
  });

  it('相对时间格式化确定可测', () => {
    const now = Date.parse('2026-12-24T12:00:00.000Z');
    assert.equal(formatRelativeUpdate('2026-12-24T01:00:00.000Z', now), '今天更新');
    assert.equal(formatRelativeUpdate('2026-12-20T12:00:00.000Z', now), '4 天前更新');
  });
});
