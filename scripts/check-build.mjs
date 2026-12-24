import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './proc-utils.mjs';
import { resolveKbBuildTarget } from './kb-dirs.ts';
import { listDemoSlugs } from './demo-slugs.mjs';
import { KB_VERSIONS } from '../theme/kb-constants.ts';

const { base, outDir } = resolveKbBuildTarget();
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

// 5. 分版本搜索索引齐全且非空
for (const version of KB_VERSIONS) {
  const staticDir = path.join(distDir, 'static');
  const file = fs
    .readdirSync(staticDir)
    .find((n) => n.startsWith(`search_index.${version}.`) && n.endsWith('.json'));
  if (!file) throw new Error(`[check-build] 缺少版本 ${version} 的搜索索引 JSON`);
  const data = JSON.parse(fs.readFileSync(path.join(staticDir, file), 'utf8'));
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`[check-build] 版本 ${version} 的搜索索引为空`);
  }
}

console.log(
  `[check-build] 全部产物断言通过（outDir=${outDir}，base=${base}，全路由 HTML+.md 共 ${locs.length} 组，demo ${slugs.length} 个，API 类页面 ${checkedApiPages.join('/')}）`,
);
