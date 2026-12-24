import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createEditBridgeServer } from './edit-bridge.mjs';
import { checkPortalConsistency, writeCatalogAndDerived } from './portal-store.ts';
import { rspressBin, projectRoot } from './proc-utils.mjs';

function loadPlaywrightChromium() {
  const requireFromRoot = createRequire(path.join(projectRoot, 'package.json'));
  const mod = process.env.PLAYWRIGHT_CORE_PATH
    ? requireFromRoot(process.env.PLAYWRIGHT_CORE_PATH)
    : (() => {
        try {
          return requireFromRoot('playwright-core');
        } catch {
          throw new Error('未找到 playwright-core，请先 npm install --no-save playwright-core 或设置 PLAYWRIGHT_CORE_PATH');
        }
      })();
  return mod.chromium;
}

function detectBrowserPath() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('未找到 Chrome/Edge，请设置 CHROME_PATH');
  return found;
}

const BRIDGE_PORT = Number(process.env.E2E_BRIDGE_PORT || 4175);
const DEV_PORT = Number(process.env.E2E_DEV_PORT || 4273);
const DEV_BASE = `http://127.0.0.1:${DEV_PORT}`;
const OUT_DIR = path.join(projectRoot, 'verification');
fs.mkdirSync(OUT_DIR, { recursive: true });

const report = { nodeVersion: process.version, checks: [], restoredCleanly: false };
function assert(cond, name, detail) {
  report.checks.push({ name, pass: Boolean(cond), ...(detail ? { detail } : {}) });
  if (!cond) throw new Error(`E2E 断言失败: ${name} ${JSON.stringify(detail)}`);
  console.log('PASS:', name, detail ? JSON.stringify(detail) : '');
}

const catalogFile = path.join(projectRoot, 'portal', 'catalog.json');
const origCatalogRaw = fs.readFileSync(catalogFile, 'utf8');
const guideDir = path.join(projectRoot, 'docs', 'v1', 'guide');
const origGuideFiles = new Set(fs.readdirSync(guideDir));

const bridge = createEditBridgeServer({ root: projectRoot, touchConfig: true });
let devChild = null;
const devLogs = [];
let lastDevLogAt = Date.now();
let browser = null;
let failed = false;

async function waitForHttp(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // 尚未就绪或正在重启
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`等待服务超时: ${url}\n${devLogs.slice(-40).join('\n')}`);
}

// Rspress dev 对文件变更重启有防抖窗口；先等防抖窗口结束，再轮询服务恢复，确保拿到重启后的新配置与侧边栏
async function settleDev() {
  await new Promise((r) => setTimeout(r, 1500));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (Date.now() - lastDevLogAt >= 1600) {
      try {
        const res = await fetch(`${DEV_BASE}/`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch {
        // 重启尚未就绪
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  await waitForHttp(`${DEV_BASE}/`);
}

try {
  await new Promise((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(BRIDGE_PORT, '127.0.0.1', resolve);
  });
  devChild = spawn(process.execPath, [rspressBin, 'dev', '--host', '127.0.0.1', '--port', String(DEV_PORT)], {
    cwd: projectRoot,
    env: { ...process.env, RSPRESS_PERSISTENT_CACHE: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  devChild.stdout.on('data', (d) => { devLogs.push(String(d)); lastDevLogAt = Date.now(); });
  devChild.stderr.on('data', (d) => { devLogs.push(String(d)); lastDevLogAt = Date.now(); });

  await waitForHttp(`${DEV_BASE}/`);
  await waitForHttp(`http://127.0.0.1:${BRIDGE_PORT}/api/health`);

  // 0. 写入桥安全边界测试（Node 侧直接请求）
  const bridgeUrl = `http://127.0.0.1:${BRIDGE_PORT}`;
  const evilOriginRes = await fetch(`${bridgeUrl}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Rill-Editor': '1', Origin: 'https://evil.example' },
    body: JSON.stringify({ kind: 'link', title: 'x', url: 'https://example.com' }),
  });
  assert(evilOriginRes.status === 403, '写入桥拒绝非回环 Origin 的跨站请求（防 CSRF）', { status: evilOriginRes.status });

  const noHeaderRes = await fetch(`${bridgeUrl}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'link', title: 'x', url: 'https://example.com' }),
  });
  assert(noHeaderRes.status === 403, '写入桥拒绝缺少 X-Rill-Editor 自定义头的 POST', { status: noHeaderRes.status });

  const jsSchemeRes = await fetch(`${bridgeUrl}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Rill-Editor': '1', Origin: DEV_BASE },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: '恶意协议', url: 'javascript:alert(1)' }),
  });
  const jsBody = await jsSchemeRes.json();
  assert(jsSchemeRes.status === 400 && jsBody.ok === false, '写入桥拒绝 javascript: 伪协议外链', { status: jsSchemeRes.status });

  // 1. 浏览器端到端编辑（开发热更新模式）
  const chromium = loadPlaywrightChromium();
  browser = await chromium.launch({
    executablePath: detectBrowserPath(),
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })).newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  const gotoDev = async (url) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
        return;
      } catch (err) {
        if (String(err).includes('ERR_ABORTED') && attempt < 3) {
          await settleDev();
          continue;
        }
        throw err;
      }
    }
  };

  // 主页 PandaWiki 风格检查
  await page.goto(`${DEV_BASE}/`, { waitUntil: 'networkidle' });
  await page.locator('.rill-summary-box').waitFor({ state: 'visible' });
  assert((await page.locator('.rill-entry-card').count()) >= 6, '主页按分组渲染 PandaWiki 风格卡片');
  assert((await page.locator('.rp-sidebar-item').count()) >= 8, '主页左侧目录树包含页面与外链目录项');
  await page.screenshot({ path: path.join(OUT_DIR, 'home-panda-style.png'), fullPage: true });

  // 进入管理页，自动检测到默认 4175 本地桥
  await page.goto(`${DEV_BASE}/admin`, { waitUntil: 'networkidle' });
  await page.locator('.rill-admin__mode-line', { hasText: '本地桥已连接' }).waitFor({ state: 'visible', timeout: 10000 });
  assert(true, '管理页自动检测到本地写入桥（4175）');

  // 新建外部链接
  await page.getByRole('button', { name: '+ 外部链接' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible' });
  await page.locator('#rill-f-title').fill('E2E测试外链-Phaser');
  await page.locator('#rill-f-summary').fill('浏览器写入的外部链接简介');
  await page.locator('#rill-f-url').fill('javascript:alert(1)');
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  await page.waitForTimeout(300);
  const nativeInvalid = await page.locator('#rill-f-url').evaluate((el) => !el.checkValidity());
  const stillOpen = await page.locator('dialog[open]').isVisible();
  const noBadUrlInCatalog = !fs.readFileSync(catalogFile, 'utf8').includes('javascript:');
  assert(nativeInvalid && stillOpen && noBadUrlInCatalog, '原生 HTML5 约束在提交前拦截 javascript: 非法协议且不入库', { nativeInvalid, stillOpen });
  await page.screenshot({ path: path.join(OUT_DIR, 'admin-editor-validation.png') });

  await page.locator('#rill-f-url').fill('https://example.com/e2e-phaser');
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 10000 });
  await settleDev();
  const catAfterLink = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  assert(catAfterLink.groups.some((g) => g.items.some((i) => i.url === 'https://example.com/e2e-phaser')), '外链已通过写入桥真实写入 portal/catalog.json');

  // 加外链后侧边栏目录中也应出现该外链（自动等待 dev 重启完成后的 DOM）
  await page.goto(`${DEV_BASE}/`, { waitUntil: 'networkidle' });
  await page.locator('.rp-sidebar-item', { hasText: 'E2E测试外链-Phaser' }).first().waitFor({ state: 'attached', timeout: 15000 });
  assert(true, '新增外部链接已同步出现在左侧目录树');

  await page.goto(`${DEV_BASE}/admin`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: '+ 新建页面' }).waitFor({ state: 'visible' });

  // 新建正文页面
  await page.getByRole('button', { name: '+ 新建页面' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible' });
  await page.locator('#rill-f-title').fill('E2E临时测试页');
  await page.locator('#rill-f-slug').fill('e2e-temp-page');
  await page.locator('#rill-f-summary').fill('由管理员在网页输入正文创建的测试页面');
  await page.locator('#rill-f-content').fill('## 概述\n\n这是管理员网页输入的正文内容。\n\n- [外部参考](https://example.com/ref)\n');
  await page.screenshot({ path: path.join(OUT_DIR, 'admin-create-page-dialog.png') });
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 10000 });

  const pageFilePath = path.join(guideDir, 'e2e-temp-page.md');
  assert(fs.existsSync(pageFilePath), '新建页面已写入 docs/v1/guide/e2e-temp-page.md 源文件');
  const pageFileText = fs.readFileSync(pageFilePath, 'utf8');
  assert(pageFileText.includes('这是管理员网页输入的正文内容'), '源 Markdown 文件包含输入的正文');

  // 跳转到新页面验证真实渲染与侧边栏（docs/ add 触发一次原生重启，先等防抖与重启完成）
  await settleDev();
  await gotoDev(`${DEV_BASE}/guide/e2e-temp-page`);
  await page.getByText('这是管理员网页输入的正文内容').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('.rp-sidebar-item', { hasText: 'E2E临时测试页' }).first().waitFor({ state: 'visible', timeout: 15000 });
  assert(true, '新页面已出现在左侧目录树并可正常打开渲染');
  await page.screenshot({ path: path.join(OUT_DIR, 'admin-new-page-rendered.png') });

  // 回到管理页编辑刚建的页面，验证正文回填与更新
  await settleDev();
  await page.goto(`${DEV_BASE}/admin`, { waitUntil: 'networkidle' });
  const row = page.locator('tr', { hasText: 'E2E临时测试页' });
  await row.getByRole('button', { name: '编辑' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible' });
  const loadedContent = await page.locator('#rill-f-content').inputValue();
  assert(loadedContent.includes('这是管理员网页输入的正文内容'), '编辑已有页面时正文从磁盘源文件无损回填');
  await page.locator('#rill-f-title').fill('E2E临时测试页-已修改');
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 10000 });
  await settleDev();
  assert(fs.readFileSync(pageFilePath, 'utf8').includes('E2E临时测试页-已修改'), '编辑保存后磁盘 Markdown 标题同步更新');
  await page.screenshot({ path: path.join(OUT_DIR, 'admin-edit-saved.png') });

  // Agent CLI 编辑冒烟测试（同一源文件系统）
  execFileSync(process.execPath, [
    path.join(projectRoot, 'scripts/portal.mjs'),
    'add-link', '--group', 'links', '--title', 'E2E-CLI-外链', '--url', 'https://example.com/cli-added', '--summary', 'CLI 添加',
  ], { cwd: projectRoot, stdio: 'pipe' });
  execFileSync(process.execPath, [
    path.join(projectRoot, 'scripts/portal.mjs'),
    'check',
  ], { cwd: projectRoot, stdio: 'pipe' });
  assert(
    JSON.parse(fs.readFileSync(catalogFile, 'utf8')).groups.some((g) => g.items.some((i) => i.url === 'https://example.com/cli-added')),
    'Agent 通过 portal.mjs CLI 添加外链成功且通过一致性 check',
  );

  assert(pageErrors.length === 0, '编辑全流程浏览器零未捕获 JS 异常', { pageErrors });
} catch (error) {
  failed = true;
  report.failure = String(error?.stack || error);
  report.devLogsTail = devLogs.join('').slice(-2500);
  console.error(error);
} finally {
  if (browser) await browser.close();
  if (devChild) {
    devChild.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 800));
    try { devChild.kill('SIGKILL'); } catch { /* already exited */ }
  }
  await new Promise((resolve) => bridge.close(() => resolve()));

  // 还原全部测试产生的文件与目录配置
  writeCatalogAndDerived(JSON.parse(origCatalogRaw), projectRoot);
  for (const file of fs.readdirSync(guideDir)) {
    if (!origGuideFiles.has(file) && /\.mdx?$/.test(file)) {
      fs.rmSync(path.join(guideDir, file), { force: true });
    }
  }
  fs.writeFileSync(catalogFile, origCatalogRaw, 'utf8');

  const problems = checkPortalConsistency(projectRoot);
  report.restoredCleanly = problems.length === 0;
  if (problems.length > 0) {
    failed = true;
    console.error('还原后一致性检查失败:', problems);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'admin-edit-e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

if (failed) process.exit(1);
console.log(`[e2e:admin] 全部 ${report.checks.length} 项断言通过，测试数据已干净还原（restoredCleanly=${report.restoredCleanly}）`);
