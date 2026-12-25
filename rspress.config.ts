import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@rspress/core';
import { pluginTypeDoc } from '@rspress/plugin-typedoc';
import { attachmentRehypePlugin } from './scripts/attachment-link-plugin.ts';
import { resolvePublicAssetRel } from './scripts/public-assets.ts';
import { resolveKbBuildTarget } from './scripts/kb-dirs.ts';
import {
  filterCatalogForMarketVisibility,
  isMarketUrlPath,
  type PortalCatalog,
} from './theme/portal-shared.ts';
import { buildSidebarGroupsFromCatalog } from './theme/sidebar-tree.ts';

const { base, outDir, variant } = resolveKbBuildTarget();
const catalogFile = path.resolve(import.meta.dirname, 'portal/catalog.json');
const publicDirAbs = path.resolve(import.meta.dirname, 'docs/public');
const publicCatalogCacheFile = path.resolve(import.meta.dirname, 'node_modules', '.cache', 'rill-kb', 'catalog-public.json');

function readCatalogFresh(): PortalCatalog {
  return JSON.parse(fs.readFileSync(catalogFile, 'utf8')) as PortalCatalog;
}

function writePublicCatalogCache() {
  fs.mkdirSync(path.dirname(publicCatalogCacheFile), { recursive: true });
  const publicCatalog = filterCatalogForMarketVisibility(readCatalogFresh(), false);
  fs.writeFileSync(publicCatalogCacheFile, JSON.stringify(publicCatalog), 'utf8');
}

if (variant === 'public') writePublicCatalogCache();

function visibleCatalog(catalog: PortalCatalog): PortalCatalog {
  return variant === 'public' ? filterCatalogForMarketVisibility(catalog, false) : catalog;
}

function buildNavForVariant() {
  return [
    { text: '首页', link: '/', activeMatch: '^/$' },
    { text: '开发指南', link: '/guide/getting-started', activeMatch: '^/guide/' },
    { text: '组件与示例', link: '/components/demos', activeMatch: '^/components/' },
    ...(variant === 'public' ? [] : [{ text: '市场分析', link: '/market/market-home', activeMatch: '^/market/' }]),
    { text: 'API 参考', link: '/api/', activeMatch: '^/api/' },
    { text: '管理', link: '/admin', activeMatch: '^/admin' },
  ];
}

function buildSidebarFromCatalog(catalog: PortalCatalog) {
  const cat = visibleCatalog(catalog);
  return {
    '/': [
      { text: `${cat.site.icon} ${cat.site.title}`, link: '/' },
      ...buildSidebarGroupsFromCatalog(cat),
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

function nodeText(node: any): string {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.value === 'string') return node.value;
  return Array.isArray(node.children) ? node.children.map(nodeText).join('') : '';
}

function removePublicMarketHeadingPlugin() {
  return (tree: any) => {
    if (!tree || !Array.isArray(tree.children)) return;
    tree.children = tree.children.filter(
      (n: any) => !(n?.type === 'element' && n.tagName === 'h2' && nodeText(n).trim() === '市场分析'),
    );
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
      if (variant === 'public') writePublicCatalogCache();
      config.themeConfig = config.themeConfig || {};
      config.themeConfig.sidebar = buildSidebarFromCatalog(catalog);
      config.themeConfig.nav = buildNavForVariant();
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
  route: variant === 'public' ? { exclude: ['**/market/**'] } : {},
  llms: true,
  markdown: {
    link: {
      checkDeadLinks: {
        excludes: (url: string) =>
          resolvePublicAssetRel(url, publicDirAbs, base) !== null ||
          (variant === 'public' && isMarketUrlPath(url, base)),
      },
    },
    rehypePlugins: [
      [
        attachmentRehypePlugin,
        { publicDir: publicDirAbs, base },
      ] as any,
      ...(variant === 'public' ? [removePublicMarketHeadingPlugin] : []),
    ],
  },
  ...(variant === 'public'
    ? {
        builderConfig: {
          resolve: {
            alias: {
              '../../portal/catalog.json$': publicCatalogCacheFile,
            },
          },
        },
      }
    : {}),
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
    nav: buildNavForVariant(),
    sidebar: buildSidebarFromCatalog(readCatalogFresh()),
  },
});
