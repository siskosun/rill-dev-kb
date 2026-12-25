import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './proc-utils.mjs';
import { resolveKbBuildTarget } from './kb-dirs.ts';
import { listDemoSlugs } from './demo-slugs.mjs';

const { base, outDir, variant } = resolveKbBuildTarget();
const distDir = path.join(projectRoot, outDir);
const slugs = listDemoSlugs(projectRoot);

function mustExist(absPath) {
  if (!fs.existsSync(absPath) || fs.statSync(absPath).size === 0) {
    throw new Error(`[check-build] 产物缺失或为空: ${path.relative(projectRoot, absPath)}`);
  }
  return absPath;
}

function listFilesRecursive(dir, filterFn = () => true) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFilesRecursive(full, filterFn) : filterFn(full) ? [full] : [];
  });
}

function routeCandidates(relFromBase, ext) {
  if (relFromBase === '' || relFromBase.endsWith('/')) return [`${relFromBase}index${ext}`];
  return [`${relFromBase}${ext}`, `${relFromBase}/index${ext}`];
}

mustExist(path.join(distDir, 'index.html'));
mustExist(path.join(distDir, 'index.md'));
mustExist(path.join(distDir, 'llms.txt'));
mustExist(path.join(distDir, 'llms-full.txt'));
const sitemapXml = fs.readFileSync(mustExist(path.join(distDir, 'sitemap.xml')), 'utf8');

// 1. 全站每个 sitemap 路由都有对应 HTML 与每页 .md，且 URL 前缀与本次 base 严格一致
const locs = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (locs.length === 0) throw new Error('[check-build] sitemap.xml 未解析到任何 <loc> URL');

for (const loc of locs) {
  const pathname = new URL(loc, 'https://rill-kb.local').pathname;
  if (!(pathname === base || pathname.startsWith(base))) {
    throw new Error(`[check-build] sitemap 路由 base 前缀不符（期望 ${base}）: ${pathname}`);
  }
  const rel = pathname.slice(base.length).replace(/^\/+/, '');
  const htmlOk = routeCandidates(rel, '.html').some((p) => fs.existsSync(path.join(distDir, p)) && fs.statSync(path.join(distDir, p)).size > 0);
  const mdOk = routeCandidates(rel, '.md').some((p) => fs.existsSync(path.join(distDir, p)) && fs.statSync(path.join(distDir, p)).size > 0);
  if (!htmlOk || !mdOk) {
    throw new Error(`[check-build] 路由 ${pathname} 缺少对应产物（html=${htmlOk}, md=${mdOk}）`);
  }
}

const allMdFiles = listFilesRecursive(distDir, (f) => f.endsWith('.md'));
if (allMdFiles.length !== locs.length) {
  throw new Error(`[check-build] 产物 .md 页数 (${allMdFiles.length}) 与 sitemap 页面数 (${locs.length}) 不一致`);
}

// 2. base 污染反向检查
for (const rel of ['index.md', 'llms.txt', 'components/object-pool.md', 'components/demos.md']) {
  const text = fs.readFileSync(mustExist(path.join(distDir, rel)), 'utf8');
  if (base === '/') {
    if (text.includes('](/kb/') || text.includes('href="/kb/') || text.includes('src="/kb/')) {
      throw new Error(`[check-build] 根路径构建 ${rel} 被污染，出现了 /kb/ 链接`);
    }
  } else if (text.includes('](/demos/') || text.includes('href="/demos/')) {
    throw new Error(`[check-build] 子路径构建（${base}）${rel} 出现未带 base 的 /demos/ 链接`);
  }
}

// 3. demo 产物与文档内嵌链接（按精确 URL 匹配）
for (const slug of slugs) {
  const htmlPath = mustExist(path.join(distDir, 'demos', slug, 'index.html'));
  const html = fs.readFileSync(htmlPath, 'utf8');
  const assetRefs = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((m) => m[1]);
  if (assetRefs.length === 0) throw new Error(`[check-build] ${slug} index.html 未找到相对路径资源引用`);
  for (const ref of assetRefs) {
    mustExist(path.join(distDir, 'demos', slug, ref));
  }
}

const objectPoolMd = fs.readFileSync(mustExist(path.join(distDir, 'components/object-pool.md')), 'utf8');
if (!objectPoolMd.includes('export class ObjectPool')) {
  throw new Error('[check-build] object-pool.md 未内联 file= 引入的源码');
}
const expectedBaseLinkPrefix = base === '/' ? '' : base.replace(/\/+$/, '');
const expectedDemoMdLink = `](${expectedBaseLinkPrefix}/demos/pool-dodge/index.html)`;
const llmGuideHtml = fs.readFileSync(mustExist(path.join(distDir, 'guide', 'llm-guide-zhichao.html')), 'utf8');
const expectedZipHtmlHref = `${expectedBaseLinkPrefix}/skills/game-compass-v1.0.0.zip`;
if (!llmGuideHtml.includes(`href="${expectedZipHtmlHref}"`)) {
  throw new Error(`[check-build] 附件插件未把静态 zip 链接重写为带 base 的精确地址（期望 href="${expectedZipHtmlHref}"）`);
}
if (!llmGuideHtml.includes('download="game-compass-v1.0.0.zip"') && !llmGuideHtml.includes('download')) {
  throw new Error('[check-build] 附件链接缺少 download 下载属性');
}
for (const zipRel of ['skills/game-compass-v1.0.0.zip', 'skills/product-investment-gate-v1.0.0.zip', 'skills/venus-recall-v1.0.0.zip']) {
  mustExist(path.join(distDir, zipRel));
}

if (!objectPoolMd.includes(expectedDemoMdLink)) {
  throw new Error(`[check-build] object-pool.md 缺少精确 demo 链接 ${expectedDemoMdLink}`);
}

// 4. TypeDoc 源目录 md 与站点内 HTML/md 都齐全（自动扫描 components/*.ts 中的导出类）
const componentsDir = path.join(projectRoot, 'components');
const componentTsFiles = fs
  .readdirSync(componentsDir)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .sort();
const checkedApiPages = [];
for (const file of componentTsFiles) {
  const modBase = file.replace(/\.ts$/, '');
  const src = fs.readFileSync(path.join(componentsDir, file), 'utf8');
  const classMatch = src.match(/export\s+class\s+([A-Za-z0-9_]+)/);
  if (!classMatch) continue;
  const className = classMatch[1];
  mustExist(path.join(projectRoot, 'docs', 'v1', 'api', 'classes', `${modBase}.${className}.md`));
  mustExist(path.join(distDir, 'api', 'classes', `${modBase}.${className}.html`));
  mustExist(path.join(distDir, 'api', 'classes', `${modBase}.${className}.md`));
  checkedApiPages.push(className);
}
if (checkedApiPages.length === 0) {
  throw new Error('[check-build] 未校验到任何 TypeDoc 类页面');
}

// 5. 单版本搜索索引齐全且非空、无 v1/v2 分版本索引残留
const staticDir = path.join(distDir, 'static');
const indexFiles = fs.readdirSync(staticDir).filter((n) => /^search_index(?:\.[^.]+)*\.json$/.test(n));
if (indexFiles.length !== 1) {
  throw new Error(`[check-build] 期望只有 1 份搜索索引 JSON，实际为 ${indexFiles.length} 份: ${indexFiles.join(', ')}`);
}
if (!/^search_index\.zh\.[a-f0-9]+\.json$/.test(indexFiles[0])) {
  throw new Error(`[check-build] 搜索索引文件名应是非版本前缀的 search_index.zh.<hash>.json，实际: ${indexFiles[0]}`);
}
const indexData = JSON.parse(fs.readFileSync(path.join(staticDir, indexFiles[0]), 'utf8'));
if (!Array.isArray(indexData) || indexData.length === 0) {
  throw new Error('[check-build] 搜索索引为空');
}
if (indexData.some((p) => typeof p.routePath === 'string' && (p.routePath === '/v2' || p.routePath.startsWith('/v2/')))) {
  throw new Error('[check-build] 搜索索引中仍包含 /v2 路由');
}
const v2Sitemap = locs.filter((loc) => {
  const pathname = new URL(loc, 'https://rill-kb.local').pathname;
  return pathname === `${base}v2` || pathname.startsWith(`${base}v2/`);
});
if (v2Sitemap.length > 0) {
  throw new Error(`[check-build] sitemap 中仍包含 v2 页面: ${v2Sitemap.join(', ')}`);
}

if (variant === 'public') {
  const leakSentinels = [
    '归因血缘未闭合',
    '游戏投放效果：归因口径与成熟队列',
    '世界书（World Book）是供内容创作',
    '市场数据接口登记表',
  ];
  if (fs.existsSync(path.join(distDir, 'market'))) {
    throw new Error('[check-build] public 变体中仍存在 market 静态目录');
  }
  const marketLocs = locs.filter((loc) => {
    const pathname = new URL(loc, 'https://rill-kb.local').pathname;
    return pathname === `${base}market` || pathname === `${base}market/` || pathname.startsWith(`${base}market/`);
  });
  if (marketLocs.length > 0) {
    throw new Error(`[check-build] public 变体 sitemap 仍包含市场路由: ${marketLocs.join(', ')}`);
  }
  if (indexData.some((p) => typeof p.routePath === 'string' && (p.routePath === '/market' || p.routePath.startsWith('/market/')))) {
    throw new Error('[check-build] public 变体搜索索引仍包含 /market 页面');
  }
  const allFiles = listFilesRecursive(distDir, (f) => /\.(html|md|txt|json|js)$/i.test(f));
  for (const file of allFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const s of leakSentinels) {
      if (text.includes(s)) {
        throw new Error(`[check-build] public 变体产物泄漏了市场内容哨兵「${s}」于 ${path.relative(distDir, file)}`);
      }
    }
  }
  const homeHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const basePrefix = base.endsWith('/') ? base.slice(0, -1) : base;
  const marketGroupHrefTag = `<a href="${basePrefix}/market/market-home" class="rp-sidebar-item rp-sidebar-group`;
  if (homeHtml.includes(marketGroupHrefTag)) {
    throw new Error('[check-build] public 变体首页侧边栏仍包含市场分组链接');
  }
}

console.log(
  `[check-build] 全部产物断言通过（variant=${variant}，outDir=${outDir}，base=${base}，全路由 HTML+.md 共 ${locs.length} 组，demo ${slugs.length} 个，API 类页面 ${checkedApiPages.join('/')}）`,
);
