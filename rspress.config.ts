import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@rspress/core';
import { pluginTypeDoc } from '@rspress/plugin-typedoc';
import { normalizeKbBase } from './scripts/kb-base.ts';
import { KB_DEFAULT_VERSION, KB_VERSIONS } from './theme/kb-constants.ts';
import type { PortalCatalog } from './theme/portal-shared.ts';

const base = normalizeKbBase(process.env.KB_BASE || '/');
const outDir = base !== '/' ? 'doc_build_subpath' : 'doc_build';
const catalogFile = path.resolve(import.meta.dirname, 'portal/catalog.json');

function readCatalogFresh(): PortalCatalog {
  return JSON.parse(fs.readFileSync(catalogFile, 'utf8')) as PortalCatalog;
}

function buildSidebarFromCatalog(catalog: PortalCatalog) {
  const catalogSidebarGroups = catalog.groups.map((g) => ({
    text: `${g.icon} ${g.title}`,
    collapsible: true,
    collapsed: false,
    items: g.items.map((item) =>
      item.type === 'link'
        ? { text: `${item.emoji} ${item.title}`, link: item.url }
        : { text: `${item.emoji} ${item.title}`, link: item.route },
    ),
  }));

  const linkOnlySidebarGroups = catalog.groups
    .filter((g) => g.items.some((i) => i.type === 'link'))
    .map((g) => ({
      text: `${g.icon} ${g.title}`,
      items: g.items
        .filter((i) => i.type === 'link')
        .map((i) => ({ text: `${i.emoji} ${i.title}`, link: i.url })),
    }));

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
    '/v2/': [
      { text: 'v2 预览首页', link: '/v2/' },
      { text: 'v2 演进路线', link: '/v2/guide/roadmap' },
      ...linkOnlySidebarGroups,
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
  title: 'Rill 开发知识库',
  icon: '/favicon.svg',
  globalStyles: path.resolve(import.meta.dirname, 'theme/global.css'),
  multiVersion: {
    default: KB_DEFAULT_VERSION,
    versions: KB_VERSIONS,
  },
  search: {
    versioned: true,
    searchHooks: path.resolve(import.meta.dirname, 'theme/search-hooks.ts'),
  },
  llms: true,
  plugins: [
    portalCatalogSidebarPlugin(),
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
