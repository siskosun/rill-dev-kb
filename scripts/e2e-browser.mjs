import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(projectRoot, 'package.json'));

function loadPlaywright() {
  if (process.env.PLAYWRIGHT_CORE_PATH) {
    return requireFromRoot(process.env.PLAYWRIGHT_CORE_PATH);
  }
  try {
    return requireFromRoot('playwright-core');
  } catch {
    throw new Error(
      '[e2e] 未找到 playwright-core。它是可选测试依赖（不进默认 npm install/verify）：\n' +
      '  方式 A：在仓库临时安装（不写入 package.json）：npm install --no-save playwright-core\n' +
      '  方式 B：在任意目录安装后，设 PLAYWRIGHT_CORE_PATH 指向其入口 index.js（如 C:/tools/pw/node_modules/playwright-core/index.js）。',
    );
  }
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
    '/usr/bin/chromium',
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('[e2e] 未找到 Chrome/Edge 可执行文件，请通过环境变量 CHROME_PATH 指定');
  return found;
}

const { chromium } = loadPlaywright();
const executablePath = detectBrowserPath();
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';
const OUT = path.join(projectRoot, 'verification');
fs.mkdirSync(OUT, { recursive: true });

const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  baseUrl: BASE,
  checks: [],
  consoleErrors: [],
  pageErrors: [],
};

function assert(cond, name, detail) {
  report.checks.push({ name, pass: Boolean(cond), ...(detail ? { detail } : {}) });
  if (!cond) throw new Error(`E2E 断言失败: ${name} ${JSON.stringify(detail)}`);
  console.log('PASS:', name, detail ? JSON.stringify(detail) : '');
}

async function getDemoFrame(page, urlPart) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const f = page.frames().find((fr) => fr.url().includes(urlPart));
    if (f) {
      await f.waitForLoadState('domcontentloaded');
      return f;
    }
    await page.waitForTimeout(100);
  }
  return null;
}

async function openSearch(page, query) {
  await page.getByRole('button', { name: /搜索/ }).first().click();
  const input = page.locator('input:visible').last();
  await input.waitFor({ state: 'visible', timeout: 5000 });
  await input.fill(query);
  return input;
}

async function waitForSearchPath(page, pathPart) {
  await page.waitForFunction((part) => {
    return [...document.querySelectorAll('li.rp-suggest-item a')].some((a) => (a.getAttribute('href') || '').includes(part));
  }, pathPart, { timeout: 20_000 });
}

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
page.on('console', (msg) => { if (msg.type() === 'error') report.consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => report.pageErrors.push(String(err)));

let failed = false;
try {
  await page.goto(`${BASE}/components/demos`, { waitUntil: 'networkidle' });
  assert((await page.locator('iframe').count()) === 0, '初始页面无 iframe（零 WebGL 上下文预占）');
  assert((await page.getByRole('link', { name: '快速上手' }).count()) >= 1, '左侧侧边栏已渲染开发指南链接');

  const iframeLoc = page.locator('iframe');
  await page.getByRole('button', { name: '运行可玩示例' }).nth(0).click();
  const stressFrame = await getDemoFrame(page, '/demos/pool-stress/');
  assert(Boolean(stressFrame), '压测 demo iframe 已加载');
  await stressFrame.waitForFunction(() => window.__RILL_DEMO_STATE__ && window.__RILL_DEMO_STATE__.levelIndex === 1, null, { timeout: 15000 });

  await page.waitForTimeout(2500);
  const s0 = await stressFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  await page.waitForTimeout(2000);
  const s1 = await stressFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  assert(s1.fps > 15, '无头浏览器中压测运行帧率正常（SwiftShader 软渲染）', { fps: Math.round(s1.fps) });
  assert(s1.leftAllocatedTotal - s0.leftAllocatedTotal > 1500, '左侧无池模式持续大量实例化对象', { delta2s: s1.leftAllocatedTotal - s0.leftAllocatedTotal });
  assert(s1.rightReusedTotal - s0.rightReusedTotal > 1000, '右侧对象池稳态下大量真复用', { reuseDelta2s: s1.rightReusedTotal - s0.rightReusedTotal });
  assert(s1.rightCreatedTotal - s0.rightCreatedTotal < 50, '右侧对象池累计新建进入平台期', { createDelta2s: s1.rightCreatedTotal - s0.rightCreatedTotal, rightCreatedTotal: s1.rightCreatedTotal });

  const sb = await iframeLoc.boundingBox();
  await iframeLoc.click({ position: { x: sb.width * 0.2, y: sb.height * 0.7 } });
  await page.keyboard.press('3');
  await page.waitForTimeout(400);
  assert((await stressFrame.evaluate(() => window.__RILL_DEMO_STATE__)).levelIndex === 2, '点击 iframe 聚焦后按数字键 3 可切换档位');
  await iframeLoc.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, 'demo-pool-stress-running.png') });

  // 验证 R 重置清零 carry 与累计计数（keydown 触发后立即增长新对象，故在短间隔内读数比对）
  await page.keyboard.press('r', { delay: 50 });
  await page.waitForTimeout(30);
  const afterR = await stressFrame.evaluate(() => window.__RILL_DEMO_STATE__);
  assert(afterR.leftAllocatedTotal < 600, '压测按 R 重置后左侧累计分配数从数千级清零', { before: s1.leftAllocatedTotal, after: afterR.leftAllocatedTotal });

  await page.getByRole('button', { name: '停止并释放画布' }).nth(0).click();
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 0);
  assert(true, '点击停止后 iframe 卸载，WebGL 画布释放');

  await page.goto(`${BASE}/components/demos`, { waitUntil: 'networkidle' });
  assert((await page.locator('iframe').count()) === 0, '二次进入案例页同样零预挂载 iframe');
  await page.getByRole('button', { name: '运行可玩示例' }).nth(1).click();
  const dodgeFrame = await getDemoFrame(page, '/demos/pool-dodge/');
  assert(Boolean(dodgeFrame), '玩法 demo iframe 已加载');
  await dodgeFrame.waitForFunction(() => window.__RILL_DEMO_STATE__ && window.__RILL_DEMO_STATE__.frames > 10, null, { timeout: 15000 });
  const d0 = await dodgeFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  const db = await iframeLoc.boundingBox();
  await iframeLoc.click({ position: { x: db.width * 0.85, y: db.height * 0.88 } });
  await page.keyboard.down('ArrowLeft');
  await page.waitForTimeout(450);
  await page.keyboard.up('ArrowLeft');
  const d1 = await dodgeFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  assert(d1.playerX !== d0.playerX, '鼠标点击画布与方向键控制玩家位置变化', { fromX: Math.round(d0.playerX), toX: Math.round(d1.playerX) });
  // 事件驱动等待：等至少发生 2 次「回收后再借出」的真复用（下落到回收约需 2.5~3 秒），不写死睡眠时长
  await dodgeFrame.waitForFunction(() => window.__RILL_DEMO_STATE__.reusedTotal >= 2, null, { timeout: 12000 });
  const d2 = await dodgeFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  assert(d2.reusedTotal >= 2 && d2.createdTotal <= 60, '玩法中对象池发生真复用且新建数受上限控制', { createdTotal: d2.createdTotal, reusedTotal: d2.reusedTotal, activeCount: d2.activeCount });
  await iframeLoc.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, 'demo-pool-dodge-playing.png') });

  // 验证玩法 R 重开复位玩家位置
  await iframeLoc.click({ position: { x: db.width * 0.5, y: db.height * 0.5 } });
  await page.keyboard.press('r', { delay: 80 });
  await page.waitForTimeout(350);
  const dAfterR = await dodgeFrame.evaluate(() => ({ ...window.__RILL_DEMO_STATE__ }));
  assert(Math.abs(dAfterR.playerX - 480) < 25, '玩法按 R 重开后玩家位置复位到初始中线附近', { playerX: Math.round(dAfterR.playerX) });

  const modalHrefs = () =>
    page.locator('li.rp-suggest-item').evaluateAll((lis) =>
      lis.map((li) => {
        const a = li.querySelector('a');
        return a ? new URL(a.href, location.href).pathname : '';
      }),
    );

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await openSearch(page, 'GC抖动');
  await waitForSearchPath(page, '/guide/performance');
  assert((await modalHrefs()).some((h) => h.startsWith('/guide/performance')), '浏览器弹窗搜索「GC抖动」结果行命中性能页');

  await page.locator('input:visible').last().fill('碰撞 检测');
  await waitForSearchPath(page, '/guide/performance');
  assert((await modalHrefs()).some((h) => h.startsWith('/guide/performance')), '浏览器弹窗搜索「碰撞 检测」结果行命中性能页');
  await page.screenshot({ path: path.join(OUT, 'search-collision-space.png') });

  await page.locator('input:visible').last().fill('弹幕 卡顿');
  await waitForSearchPath(page, '/guide/performance');
  assert((await modalHrefs()).some((h) => h.startsWith('/guide/performance')), '浏览器弹窗搜索「弹幕 卡顿」结果行命中性能页（第 5 类锚定查询）');

  // 同页不重复断言：只看弹窗内 li.rp-suggest-item 行（不受背景侧边栏/正文链接干扰），并断言条数非零
  await page.locator('input:visible').last().fill('对象池');
  await page.waitForFunction(() => document.querySelectorAll('li.rp-suggest-item').length >= 2, null, { timeout: 20_000 });
  await page.waitForTimeout(200);
  const modalPaths = (await modalHrefs()).map((h) => h.split('#')[0].replace(/\/$/, '') || '/');
  assert(modalPaths.length >= 2, '弹窗搜索结果行非空（防选择器匹配 0 假通过）', { modalPaths });
  assert(new Set(modalPaths).size === modalPaths.length, '弹窗搜索「对象池」同一页面不出现重复结果行', { modalPaths });

  await page.locator('input:visible').last().fill('WebGPU');
  await page.waitForTimeout(800);
  assert((await modalHrefs()).length === 0, '关闭 v2 后弹窗搜索原 v2 关键词 WebGPU 为 0 条');
  await page.keyboard.press('Escape');

  const sitemapText = await (await page.request.get(`${BASE}/sitemap.xml`)).text();
  assert(!sitemapText.includes('/v2/'), 'sitemap.xml 不再包含 /v2 页面');

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  assert((await page.title()).includes('巴吉度知识库'), '浏览器标题已改为巴吉度知识库');
  assert((await page.getByRole('button', { name: 'v1', exact: true }).count()) === 0, '顶部不再显示 v1/v2 版本切换下拉按钮');
  assert((await page.locator('a', { hasText: 'v2 演进路线' }).count()) === 0, '页面不再出现 v2 演进路线入口');
  const homeText = await page.locator('body').innerText();
  assert(homeText.includes('巴吉度知识库') && !homeText.includes('Rill 开发知识库'), '页面可见站名已改为巴吉度知识库且无旧站名残留');

  const guideSidebarInfo = await page.evaluate(() => {
    const links = [...document.querySelectorAll('a.rp-sidebar-item:not(.rp-sidebar-group)')];
    const hrefs = links.map((a) => new URL(a.href, location.href).pathname);
    const guideIdxs = hrefs
      .map((h, i) => (h.includes('/guide/') && !h.endsWith('/guide/') ? i : -1))
      .filter((i) => i >= 0);
    const pinnedA = links.find((a) => new URL(a.href, location.href).pathname.endsWith('/guide/pinned-docs'));
    const pinnedIdx = pinnedA ? links.indexOf(pinnedA) : -1;
    const fw = pinnedA ? getComputedStyle(pinnedA).fontWeight : '';
    const childFw = pinnedA && pinnedA.querySelector('*') ? getComputedStyle(pinnedA.querySelector('*')).fontWeight : fw;
    return { guideIdxs, pinnedIdx, fw, childFw, hrefs: guideIdxs.map((i) => hrefs[i]) };
  });
  assert(
    guideSidebarInfo.pinnedIdx >= 0 && guideSidebarInfo.pinnedIdx === Math.min(...guideSidebarInfo.guideIdxs),
    '开发指南侧边栏最上方条目是置顶文档',
    guideSidebarInfo,
  );
  assert(
    guideSidebarInfo.fw === 'bold' || parseInt(guideSidebarInfo.fw, 10) >= 600 || guideSidebarInfo.childFw === 'bold' || parseInt(guideSidebarInfo.childFw, 10) >= 600,
    '侧边栏「置顶文档」字体已加粗',
    { fw: guideSidebarInfo.fw, childFw: guideSidebarInfo.childFw },
  );

  const marketTreeInfo = await page.evaluate(() => {
    const topHeaders = [...document.querySelectorAll('a.rp-sidebar-group[data-depth="0"]')];
    const marketHead = topHeaders.find((a) => a.textContent.includes('市场分析'));
    const venusHead = topHeaders.find((a) => a.textContent.includes('Venus 工作室'));
    if (!marketHead || !venusHead) return { found: false };
    const body = marketHead.nextElementSibling;
    const childGroupTexts = body ? [...body.querySelectorAll('a.rp-sidebar-group[data-depth="1"]')].map((el) => el.textContent) : [];
    const venusBody = venusHead.nextElementSibling;
    const venusHasMarket = venusBody ? [...venusBody.querySelectorAll('.rp-sidebar-group')].some((el) => el.textContent.includes('市场分析')) : true;
    return {
      found: true,
      href: new URL(marketHead.href, location.href).pathname,
      collapsedRows: body ? body.style.gridTemplateRows : '',
      childGroupTexts,
      venusHref: new URL(venusHead.href, location.href).pathname,
      venusHasMarket,
      topLevelMarketCount: topHeaders.filter((a) => a.textContent.includes('市场分析')).length,
    };
  });
  assert(
    marketTreeInfo.found
      && marketTreeInfo.topLevelMarketCount === 1
      && marketTreeInfo.href.endsWith('/market/market-home')
      && marketTreeInfo.childGroupTexts.length === 4
      && !marketTreeInfo.venusHasMarket,
    '市场分析为根目录顶层组（链接到入口页）且包含四个子目录，Venus 下不再有市场子组',
    marketTreeInfo,
  );
  assert(
    marketTreeInfo.collapsedRows === '0fr',
    '含四个子目录的市场分析组默认折叠（grid-template-rows 为 0fr）',
    { collapsedRows: marketTreeInfo.collapsedRows },
  );

  await page.goto(`${BASE}/guide/pinned-docs`, { waitUntil: 'networkidle' });
  const pinnedH1 = await page.locator('h1').first().innerText();
  assert(pinnedH1.split('\n')[0].trim() === '置顶文档', '置顶文档页面 H1 标题正确', { h1: pinnedH1 });
  const expectedLinks = [
    ['vibe工程踩坑心得', 'https://moqipobing.feishu.cn/wiki/BZh5wQzfbiTM1WkJfJRc8DPrn8f'],
    ['玩吧游戏选品与研发策略', 'https://moqipobing.feishu.cn/docx/AVCDdfX1zo8PqFxGfrhcdJOwnHz'],
    ['AI原生互动玩法工程规范', 'https://moqipobing.feishu.cn/docx/DjuBdftpCogIuaxPsQDcJvE5nu4'],
  ];
  for (const [text, href] of expectedLinks) {
    const link = page.locator(`a[href="${href}"]`).filter({ hasText: text }).first();
    await link.waitFor({ state: 'visible', timeout: 5000 });
  }
  assert(true, '置顶文档正文渲染三篇飞书文档链接且地址精确匹配');

  const expectedOnedevPrompt = `在当前本机完成 OneDev 的 Codex 客户端配置，使我可以在 Codex 中操作 OneDev 的项目、Issue、PR 和 CI。

目标服务器：https://onedev.wbgameshelf.dynv6.net
官方仓库：https://code.onedev.io/onedev/tod
官方文档：https://docs.onedev.io/tutorials/ai/working-with-tod-and-skills

执行要求：
1. 检测当前系统、架构、TOD 版本和 Codex 技能目录。核对官方最新正式版及服务器兼容性，使用官方来源安装或更新 TOD CLI，确保新终端也能从 PATH 调用。已有正确版本则不重复安装。
2. 在 Codex 用户级目录安装或更新全部官方八个 Skills，保留完整目录及引用文件。优先使用官方推荐的安装方式，失败时从官方仓库复制。不要改变其他 Agent 的配置，不覆盖无关自定义技能。
3. 核验现有 TOD 配置和认证状态。仅复用明确对应目标服务器的有效授权，不读取无关凭据，不误用其他服务器的 Token。
4. 如果尚未认证，使用最少的人工操作完成首次飞书 SSO 登录，并引导我在本地安全配置 OneDev 访问令牌。默认使用满足指定项目操作的最小权限，扩大权限需单独确认。不要要求我将密码或令牌发到对话中，也不要将其输出到工具日志。
5. 除必要的人工身份认证外，自主执行，无需逐步确认。所有 Agent 执行的命令应避免交互卡死；网络、安装和凭据相关操作设置合理超时。遇到失败先诊断并尝试官方替代路径，不擅自关闭 TLS 验证或扩大权限。

验收标准：
- tod version 返回兼容的最新正式版；
- 脱敏核验生效的服务器地址；
- tod get-login-name 成功返回正确用户；
- tod project list 能读取已授权项目；
- 确认八个官方 Skills 均完整安装在 Codex 可识别的目录。

未经授权，不创建或修改业务项目、Issue、PR，不触发构建或部署。完成后汇报版本、安装目录、认证身份、验收结果和剩余限制。若需重启 Codex 才能加载技能，明确说明。`;

  const promptPre = page.locator('pre', { hasText: '在当前本机完成 OneDev 的 Codex 客户端配置' }).last();
  await promptPre.waitFor({ state: 'visible', timeout: 10_000 });
  assert((await promptPre.innerText()).trim() === expectedOnedevPrompt.trim(), '置顶文档底部渲染完整 OneDev 提示词原文（含服务器/仓库/文档、5 条要求、5 条验收）');

  const promptCopyBtn = page.locator('button.rp-code-copy-button');
  assert((await promptCopyBtn.count()) === 1, '提示词代码块提供一键复制按钮（CopyCodeButton）', { count: await promptCopyBtn.count() });

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
  await promptCopyBtn.click();
  await page.waitForFunction(() => document.querySelector('button.rp-code-copy-button')?.classList.contains('rp-code-copy-button--copied'), null, { timeout: 5000 });
  const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
  const normClip = clipboardText.replace(/\r\n/g, '\n');
  assert(normClip.trim() === expectedOnedevPrompt.trim(), '点击复制按钮后系统剪贴板内容与完整提示词原文一致（仅系统换行符归一化差异）', { copiedLen: normClip.trim().length, expectedLen: expectedOnedevPrompt.trim().length });

  await page.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
  assert((await page.locator('.rill-admin__breadcrumb').innerText()).includes('巴吉度知识库'), '管理后台面包屑站名已改为巴吉度知识库');

  await page.goto(`${BASE}/api/classes/object-pool.ObjectPool`, { waitUntil: 'networkidle' });
  const apiBody = await page.locator('body').innerText();
  assert(apiBody.includes('ObjectPool') && apiBody.includes('acquire'), 'TypeDoc API 页面正常渲染 ObjectPool 与 acquire 文档');

  // 新主页 PandaWiki 风格与只读管理页导出模式检查
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.locator('.rill-summary-box').waitFor({ state: 'visible' });
  assert((await page.locator('.rill-entry-card').count()) >= 6, '主页渲染分组卡片与「内容摘要」框');
  await page.screenshot({ path: path.join(OUT, 'home-portal-built.png'), fullPage: true });

  await page.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
  await page.evaluate(() => window.scrollTo(0, 0));
  const tableFits = await page.locator('.rill-admin__table-wrap').evaluate((el) => el.scrollWidth <= el.clientWidth + 2);
  assert(tableFits, '管理页表格在当前视口无横向滚动溢出');
  await page.screenshot({ path: path.join(OUT, 'admin-top-built.png') });
  await page.getByRole('button', { name: '+ 新建页面' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible' });
  await page.locator('#rill-f-title').fill('只读导出测试页');
  await page.locator('#rill-f-slug').fill('export-only-page');
  await page.locator('#rill-f-content').fill('## 概述\n\n导出模式正文。\n');
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 8000 });
  assert((await page.locator('.rill-export-box').isVisible()) && (await page.locator('.rill-export-box li').count()) >= 3, '静态只读模式「新建页面」生成待下载源文件列表而不假装已上线');
  assert(!fs.existsSync(path.join(projectRoot, 'docs/v1/guide/export-only-page.md')), '只读导出模式不会在仓库里产生未下载写入的幽灵文件');
  await page.screenshot({ path: path.join(OUT, 'admin-export-mode.png') });

  assert(report.pageErrors.length === 0, '浏览器运行全程无未捕获 JS 异常', { pageErrors: report.pageErrors });
  assert(report.consoleErrors.filter((e) => !e.includes('favicon')).length === 0, '控制台无非预期 error 日志', { consoleErrors: report.consoleErrors });
} catch (error) {
  failed = true;
  report.failure = String(error?.stack || error);
  console.error(error);
} finally {
  fs.writeFileSync(path.join(OUT, 'e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  await browser.close();
}

if (failed) process.exit(1);
console.log(`[e2e] 全部 ${report.checks.length} 项断言通过，报告已写入 verification/e2e-report.json`);
