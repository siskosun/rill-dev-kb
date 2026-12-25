import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@rspress/core';
import { pluginTypeDoc } from '@rspress/plugin-typedoc';
import { normalizeKbBase } from './scripts/kb-base.ts';
import { attachmentRehypePlugin } from './scripts/attachment-link-plugin.ts';
import { resolvePublicAssetRel } from './scripts/public-assets.ts';
import type { PortalCatalog } from './theme/portal-shared.ts';

const base = normalizeKbBase(process.env.KB_BASE || '/');
const outDir = base !== '/' ? 'doc_build_subpath' : 'doc_build';
const catalogFile = path.resolve(import.meta.dirname, 'portal/catalog.json');

function readCatalogFresh(): PortalCatalog {
  return JSON.parse(fs.readFileSync(catalogFile, 'utf8')) as PortalCatalog;
}

function buildSidebarFromCatalog(catalog: PortalCatalog) {
  type SidebarGroup = { text: string; collapsible: boolean; collapsed: boolean; items: Array<{ text: string; link: string } | SidebarGroup> };
  const groups = catalog.groups.map((g): SidebarGroup & { id: string } => ({
    id: g.id,
    text: `${g.icon} ${g.title}`,
    collapsible: true,
    collapsed: false,
    items: g.items.map((item) =>
      item.type === 'link'
        ? { text: `${item.emoji} ${item.title}`, link: item.url }
        : { text: `${item.emoji} ${item.title}`, link: item.route },
    ),
  }));
  const venus = groups.find((g) => g.id === 'venus');
  const market = groups.find((g) => g.id === 'venus-market');
  if (venus && market) venus.items.push(market);
  const catalogSidebarGroups = groups.filter((g) => !venus || g.id !== 'venus-market').map(({ id, ...g }) => g);

  return {
    '/': [
      { text: `${catalog.site.icon} ${catalog.site.title}`, link: '/' },
      ...catalogSidebarGroups,
      {
        text: '📑 API 参考（TypeDoc）',
        collapsible: true,
        collapsed: false,
        items: [
          { text: 'API 索引', link: '/api/' },
          { text: 'ObjectPool 类', link: '/api/classes/object-pool.ObjectPool' },
          { text: 'CooldownGate 类', link: '/api/classes/cooldown-gate.CooldownGate' },
        ],
      },
    ],
  };
}

/**
 * 每次 Rspress build / dev 重启都在 config 钩子内从磁盘重新读取 catalog.json 覆盖侧边栏。
 * 不用静态 import catalog.json，避免 Rsbuild 的 loadConfig 把 JSON 内联进配置产物后按配置源码缓存而不刷新。
 */
function portalCatalogSidebarPlugin() {
  return {
    name: 'rill-portal-catalog-sidebar',
    config(config: Record<string, any>) {
      const catalog = readCatalogFresh();
      config.themeConfig = config.themeConfig || {};
      config.themeConfig.sidebar = buildSidebarFromCatalog(catalog);
      return config;
    },
  };
}

export default defineConfig({
  root: 'docs',
  outDir,
  base,
  lang: 'zh',
  title: '巴吉度知识库',
  icon: '/favicon.svg',
  globalStyles: path.resolve(import.meta.dirname, 'theme/global.css'),
  multiVersion: {
    default: 'v1',
    versions: ['v1'],
  },
  search: {
    versioned: false,
    searchHooks: path.resolve(import.meta.dirname, 'theme/search-hooks.ts'),
  },
  llms: true,
  markdown: {
    link: {
      checkDeadLinks: {
        excludes: (url: string) =>
          resolvePublicAssetRel(url, path.resolve(import.meta.dirname, 'docs/public'), base) !== null,
      },
    },
    rehypePlugins: [
      [
        attachmentRehypePlugin,
        { publicDir: path.resolve(import.meta.dirname, 'docs/public'), base },
      ] as any,
    ],
  },
  plugins: [
    portalCatalogSidebarPlugin(),
    ...(process.env.KB_SKIP_TYPEDOC === '1'
      ? []
      : [
          pluginTypeDoc({
            entryPoints: [
              path.resolve(import.meta.dirname, 'components/object-pool.ts'),
              path.resolve(import.meta.dirname, 'components/cooldown-gate.ts'),
            ],
            outDir: 'v1/api',
            setup(app) {
              app.options.setValue('tsconfig', path.resolve(import.meta.dirname, 'tsconfig.typedoc.json'));
            },
          }),
        ]),
  ],
  themeConfig: {
    nav: [
      { text: '首页', link: '/', activeMatch: '^/$' },
      { text: '开发指南', link: '/guide/getting-started', activeMatch: '^/guide/' },
      { text: '组件与示例', link: '/components/demos', activeMatch: '^/components/' },
      { text: 'API 参考', link: '/api/', activeMatch: '^/api/' },
      { text: '管理', link: '/admin', activeMatch: '^/admin' },
    ],
    sidebar: buildSidebarFromCatalog(readCatalogFresh()),
  },
});
