import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { planSavePayload } from './portal-store.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(projectRoot, 'package.json'));

function loadPlaywrightChromium() {
  if (process.env.PLAYWRIGHT_CORE_PATH) return requireFromRoot(process.env.PLAYWRIGHT_CORE_PATH).chromium;
  try {
    return requireFromRoot('playwright-core').chromium;
  } catch {
    throw new Error('未找到 playwright-core，请设置 PLAYWRIGHT_CORE_PATH');
  }
}

function detectBrowserPath() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('未找到 Chrome，请设置 CHROME_PATH');
  return found;
}

const ADMIN_OPEN_ID = 'ou_e2e_admin_zhangsan';
const EMP_OPEN_ID = 'ou_e2e_employee_lisi';
const MKT_ONLY_EDITOR_OPEN_ID = 'ou_e2e_market_editor_zhao';
const APP_SECRET = 'e2e-mock-feishu-app-secret-0123456789';
const AGENT_TOKEN = 'e2e_agent_bearer_token_abcdef0123456789';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {
      resolve();
    }
  });
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function runInitialBuild(repoDir, timeoutMs = 240_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoDir, 'scripts', 'run-build.mjs')], {
      cwd: repoDir,
      env: { ...process.env, KB_BASE: 'kb', RSPRESS_PERSISTENT_CACHE: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += String(d);
    });
    child.stderr.on('data', (d) => {
      out += String(d);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`初始构建失败 code=${code}\n${out.slice(-5000)}`));
      else resolve(out);
    });
  });
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待服务超时: ${url}`);
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function startMockFeishu() {
  const state = {
    currentOpenId: ADMIN_OPEN_ID,
    users: {
      [ADMIN_OPEN_ID]: { open_id: ADMIN_OPEN_ID, name: '管理员张三', tenant_key: 'tenant_e2e_live' },
      [EMP_OPEN_ID]: { open_id: EMP_OPEN_ID, name: '员工李四', tenant_key: 'tenant_e2e_live' },
      [MKT_ONLY_EDITOR_OPEN_ID]: { open_id: MKT_ONLY_EDITOR_OPEN_ID, name: '仅市场编辑赵', tenant_key: 'tenant_e2e_live' },
    },
    codes: new Map(),
    tokens: new Map(),
    authorizes: [],
    tokenRequests: [],
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'POST' && u.pathname === '/__control/set_user') {
      const b = await readBodyJson(req);
      if (!state.users[b.openId]) return send(400, { ok: false, error: 'unknown mock user' });
      state.currentOpenId = b.openId;
      return send(200, { ok: true });
    }

    if (req.method === 'GET' && u.pathname === '/authorize') {
      const redirectUri = u.searchParams.get('redirect_uri') || '';
      const clientId = u.searchParams.get('client_id') || '';
      const st = u.searchParams.get('state') || '';
      const challenge = u.searchParams.get('code_challenge') || '';
      state.authorizes.push({ redirectUri, clientId, method: u.searchParams.get('code_challenge_method') });
      const code = 'mcode_' + crypto.randomBytes(12).toString('base64url');
      state.codes.set(code, { challenge, redirectUri, openId: state.currentOpenId });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', st);
      res.writeHead(302, { Location: target.href, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (req.method === 'POST' && u.pathname === '/open-apis/authen/v2/oauth/token') {
      const body = await readBodyJson(req);
      state.tokenRequests.push({ client_id: body.client_id, grant_type: body.grant_type, redirect_uri: body.redirect_uri });
      const rec = state.codes.get(body.code);
      if (!rec || body.client_secret !== APP_SECRET || body.client_id !== 'cli_e2e_live' || body.redirect_uri !== rec.redirectUri) {
        return send(401, { code: 20003, msg: 'bad credentials' });
      }
      const ch = crypto.createHash('sha256').update(String(body.code_verifier || '')).digest('base64url');
      if (ch !== rec.challenge) return send(401, { code: 20004, msg: 'bad pkce' });
      state.codes.delete(body.code);
      const at = 'eat_' + crypto.randomBytes(24).toString('base64url');
      state.tokens.set(at, rec.openId);
      return send(200, { code: 0, access_token: at });
    }

    if (req.method === 'GET' && u.pathname === '/open-apis/authen/v1/user_info') {
      const at = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const openId = state.tokens.get(at);
      const user = openId ? state.users[openId] : null;
      if (!user) return send(401, { code: 99991661 });
      return send(200, { code: 0, data: user });
    }

    send(404, { error: 'not found' });
  });

  return { server, state };
}

function startCaddySimProxy({ proxyPort, kbPort, simClientIp = '192.168.1.50' }) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cookie = String(req.headers.cookie || '');
    const simIp = String(req.headers['x-e2e-sim-ip'] || simClientIp);

    const isOauthCbForKb = u.pathname === '/auth/callback' && cookie.includes('rill_kb_oauth_cb=');
    const isKbPath = u.pathname === '/kb' || u.pathname.startsWith('/kb/');

    if (!isOauthCbForKb && !isKbPath) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, service: 'shelf-mock', path: req.url }));
      return;
    }

    const headers = { ...req.headers };
    delete headers['x-e2e-sim-ip'];
    headers.host = `127.0.0.1:${kbPort}`;
    headers['x-real-ip'] = simIp;
    headers['x-forwarded-for'] = simIp;
    headers['x-forwarded-proto'] = 'https';
    headers.connection = 'close';

    const upstream = http.request(
      { host: '127.0.0.1', port: kbPort, method: req.method, path: req.url, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway: ' + err.message);
    });
    req.pipe(upstream);
  });
  return server;
}

const report = { nodeVersion: process.version, checks: [], consoleErrors: [], pageErrors: [], cleanupDone: false };
function assert(cond, name, detail) {
  report.checks.push({ name, pass: Boolean(cond), ...(detail !== undefined ? { detail } : {}) });
  if (!cond) throw new Error(`E2E 断言失败: ${name} ${JSON.stringify(detail)}`);
  console.log('PASS:', name, detail !== undefined ? JSON.stringify(detail).slice(0, 300) : '');
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-live-e2e-'));
const repoDir = path.join(tmpRoot, 'repo');
const releasesDir = path.join(tmpRoot, 'releases');
const currentLink = path.join(tmpRoot, 'current');
const dataDir = path.join(tmpRoot, 'data');
const remoteDir = path.join(tmpRoot, 'remote.git');

let mockFeishu = null;
let proxyServer = null;
let kbChild = null;
let browser = null;
let failed = false;
const kbLogs = [];
const allPages = [];

async function setMockUser(openId) {
  const res = await fetch(`http://127.0.0.1:${mockFeishu.port}/__control/set_user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ openId }),
  });
  if (!res.ok) throw new Error(`切换模拟飞书用户失败: ${res.status}`);
}

function makeTrackedPage(context, label) {
  const pagePromise = context.newPage();
  return pagePromise.then((page) => {
    page._label = label;
    allPages.push(page);
    page.on('console', (msg) => {
      if (msg.type() === 'error') report.consoleErrors.push(`[${label}] ${msg.text()}`);
    });
    page.on('pageerror', (err) => report.pageErrors.push(`[${label}] ${String(err)}`));
    return page;
  });
}

async function submitModalAndWaitBuild(page, expectText) {
  await page.locator('button[form="rill-editor-form"][type="submit"]').click();
  try {
    await page.locator('dialog').waitFor({ state: 'detached', timeout: 280_000 });
  } catch (err) {
    const errText = await page.locator('.rill-form__error').textContent().catch(() => '');
    throw new Error(`弹窗等待关闭超时，表单错误：${errText}；原始错误：${err.message}`);
  }
  await page.locator('.rill-admin__notice', { hasText: expectText }).waitFor({ state: 'visible', timeout: 15_000 });
}

try {
  // 1. 准备干净仓库副本（node_modules 用 junction 指向本工程，避免重复下载）
  fs.cpSync(projectRoot, repoDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(projectRoot, src);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (['node_modules', '.git', 'doc_build', 'doc_build_subpath', 'verification'].includes(parts[0])) return false;
      if (parts.some((p) => p.startsWith('.kb-trash-'))) return false;
      if (parts[0] === 'docs' && parts[1] === 'v1' && parts[2] === 'api') return false;
      if (parts[0] === 'docs' && parts[1] === 'v2' && parts[2] === 'api') return false;
      if (parts[0] === 'docs' && parts[1] === 'public' && parts[2] === 'demos') return false;
      if (/^\.env/.test(parts[parts.length - 1]) && parts[parts.length - 1] !== '.env.example') return false;
      return true;
    },
  });
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(repoDir, 'node_modules'), 'junction');

  fs.mkdirSync(remoteDir, { recursive: true });
  runGit(remoteDir, ['init', '--bare', '-b', 'main']);
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'E2E Seed']);
  runGit(repoDir, ['config', 'user.email', 'seed@example.com']);
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-m', 'initial knowledge base']);
  const remotePosix = remoteDir.replace(/\\/g, '/');
  runGit(repoDir, ['remote', 'add', 'origin', remotePosix]);
  runGit(repoDir, ['push', '-u', 'origin', 'main']);

  const initialHead = runGit(repoDir, ['rev-parse', 'HEAD']);
  console.log('[e2e:live] 开始首次子路径构建（初始 release）...');
  await runInitialBuild(repoDir);
  fs.mkdirSync(releasesDir, { recursive: true });
  fs.cpSync(path.join(repoDir, 'doc_build_subpath'), path.join(releasesDir, 'initial'), { recursive: true });
  fs.symlinkSync(path.join(releasesDir, 'initial'), currentLink, process.platform === 'win32' ? 'junction' : 'dir');

  // 2. 启动模拟飞书、KB 子进程、模拟 Caddy 代理
  mockFeishu = startMockFeishu();
  mockFeishu.port = await listen(mockFeishu.server);
  const mockOrigin = `http://127.0.0.1:${mockFeishu.port}`;

  const kbPort = await getFreePort();
  const proxyPort = await getFreePort();
  proxyServer = startCaddySimProxy({ proxyPort, kbPort });
  await listen(proxyServer, proxyPort);
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  const childEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('KB_') && !['FEISHU_', 'AUTH_', 'ADMIN_'].some((p) => k.startsWith(p))) childEnv[k] = v;
  }
  Object.assign(childEnv, {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(kbPort),
    KB_PUBLIC_ORIGIN: proxyOrigin,
    KB_BASE_PATH: '/kb',
    KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu',
    FEISHU_APP_ID: 'cli_e2e_live',
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_TENANT_KEY: 'tenant_e2e_live',
    FEISHU_AUTHORIZE_URL: `${mockOrigin}/authorize`,
    FEISHU_API_BASE: mockOrigin,
    KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    AUTH_SESSION_SECRET: 'e2e-live-session-secret-64-chars-0123456789abcdef0123456789abcd',
    AUTH_SESSION_TTL_SECONDS: '28800',
    ADMIN_FEISHU_IDS: `${ADMIN_OPEN_ID},ou_e2e_admin_wangwu`,
    KB_MARKET_EDIT_OPEN_IDS: `${ADMIN_OPEN_ID},${MKT_ONLY_EDITOR_OPEN_ID}`,
    KB_MARKET_ACCESS_OPEN_IDS: '',
    TRUSTED_PROXIES: '127.0.0.1',
    REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8',
    PC_IPS: '192.168.0.0/16',
    MOBILE_IPS: '',
    ADMIN_IPS: '',
    KB_AGENT_API_TOKEN: AGENT_TOKEN,
    KB_REPO_DIR: repoDir,
    KB_RELEASES_DIR: releasesDir,
    KB_CURRENT_LINK: currentLink,
    KB_DATA_DIR: dataDir,
    KB_NODE_BIN: process.execPath,
    KB_GIT_AUTOCOMMIT: '1',
    KB_GIT_PUSH: '1',
    KB_GIT_BRANCH: 'main',
    KB_AUTO_BUILD: '1',
    KB_KEEP_RELEASES: '4',
    KB_GIT_SYNC_DEBOUNCE_MS: '800',
    KB_GIT_RECONCILE_INTERVAL_MS: '3000',
  });

  kbChild = spawn(process.execPath, [path.join(repoDir, 'server', 'kb-server.mjs')], {
    cwd: repoDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  kbChild.stdout.on('data', (d) => kbLogs.push(String(d)));
  kbChild.stderr.on('data', (d) => kbLogs.push(String(d)));
  await waitForHttp(`http://127.0.0.1:${kbPort}/api/health`, 30_000);
  assert(true, 'kb-server.mjs 以生产环境变量独立子进程启动并通过健康检查', { pid: kbChild.pid, kbPort, proxyPort });
  const originalKbPid = kbChild.pid;

  // 3. 浏览器全流程测试
  const chromium = loadPlaywrightChromium();
  browser = await chromium.launch({
    executablePath: detectBrowserPath(),
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });

  await setMockUser(ADMIN_OPEN_ID);
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const adminPage = await makeTrackedPage(adminCtx, 'admin');

  const demoResponses = [];
  adminPage.on('response', (res) => {
    if (res.url().includes('/demos/')) demoResponses.push({ url: res.url(), status: res.status() });
  });

  await adminPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle', timeout: 60_000 });
  await adminPage.locator('.rill-summary-box').waitFor({ state: 'visible', timeout: 20_000 });
  assert(adminPage.url().startsWith(`${proxyOrigin}/kb`), '未登录访问 /kb/ 自动完成飞书 OAuth 登录并回到 /kb/ 主页', { finalUrl: adminPage.url() });
  assert(
    mockFeishu.state.authorizes.length >= 1 && mockFeishu.state.authorizes[0].redirectUri === `${proxyOrigin}/auth/callback`,
    'OAuth 回调地址为 publicOrigin + /auth/callback 且经模拟 Caddy 一次性 Cookie 分发到 KB',
    { redirectUri: mockFeishu.state.authorizes[0]?.redirectUri },
  );

  const sessionCookie = (await adminCtx.cookies()).find((c) => c.name === 'rill_kb_session');
  assert(Boolean(sessionCookie && sessionCookie.httpOnly && sessionCookie.path === '/kb'), '会话 Cookie HttpOnly 且 Path=/kb（不流向主站路径）', {
    path: sessionCookie?.path,
    httpOnly: sessionCookie?.httpOnly,
  });
  const cbCookies = await adminCtx.cookies(`${proxyOrigin}/auth/callback`);
  assert(!cbCookies.some((c) => c.name === 'rill_kb_session'), '浏览器访问 /auth/callback 时不携带 KB 会话 Cookie');

  const sInfo = await adminPage.evaluate(async (origin) => {
    const r = await fetch(`${origin}/kb/api/auth/session`, { credentials: 'same-origin' });
    const j = await r.json();
    return { ...j, raw: JSON.stringify(j) };
  }, proxyOrigin);
  assert(sInfo.authenticated && sInfo.isAdmin && sInfo.user.name === '管理员张三' && sInfo.mode === 'live', 'session 接口返回 live 模式且识别为飞书管理员');
  assert(!sInfo.raw.includes(ADMIN_OPEN_ID), '浏览器 session 响应不泄露管理员 open_id');

  // 试玩台回调与首页完全不受影响（浏览器携带 KB 登录态访问非 KB 路径）
  await adminPage.goto(`${proxyOrigin}/auth/callback?code=not-kb&state=not-kb`);
  const shelfCbBody = await adminPage.textContent('body');
  assert(shelfCbBody && shelfCbBody.includes('shelf-mock'), '无 KB 一次性 Cookie 的 /auth/callback 请求原样交给试玩台处理（互不影响）');
  await adminPage.goto(`${proxyOrigin}/`);
  assert((await adminPage.textContent('body'))?.includes('shelf-mock'), '主站 / 非 /kb 路径仍走试玩台路由');

  // Bearer 与未授权访问控制
  const noAuthMd = await fetch(`${proxyOrigin}/kb/guide/skills.md`, {
    redirect: 'manual',
    headers: { Accept: 'application/json' },
  });
  assert(noAuthMd.status === 302 || noAuthMd.status === 401, '未登录直接拉取 .md 首跳即被拒绝（302 登录或 401，不泄露正文）', { status: noAuthMd.status });
  const badBearer = await fetch(`${proxyOrigin}/kb/guide/skills.md`, { headers: { Authorization: 'Bearer wrong' } });
  assert(badBearer.status === 401, '错误 Bearer token 返回 401');
  const okBearer = await fetch(`${proxyOrigin}/kb/guide/skills.md`, { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } });
  assert(okBearer.status === 200 && (okBearer.headers.get('content-type') || '').includes('markdown'), 'AI Agent 凭 Bearer token 可直接读取私有知识库 .md 原文', {
    status: okBearer.status,
  });

  // 中文搜索在子路径 + 鉴权 + CSP 下工作
  await adminPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle' });
  await adminPage.getByRole('button', { name: /搜索/ }).first().click();
  const searchInput = adminPage.locator('input:visible').last();
  await searchInput.waitFor({ state: 'visible' });
  await searchInput.fill('GC抖动');
  await adminPage.waitForFunction(() => {
    return [...document.querySelectorAll('li.rp-suggest-item a')].some((a) => (a.getAttribute('href') || '').includes('/guide/performance'));
  }, { timeout: 20_000 });
  const modalHrefs = await adminPage.locator('li.rp-suggest-item').evaluateAll((lis) =>
    lis.map((li) => {
      const a = li.querySelector('a');
      return a ? new URL(a.href, location.href).pathname : '';
    }),
  );
  assert(modalHrefs.some((h) => h.includes('/guide/performance')) && modalHrefs.every((h) => h.startsWith('/kb/')), '子路径登录态下中文分词搜索命中且结果链接带 /kb/ 前缀', { modalHrefs });
  await adminPage.keyboard.press('Escape');

  // Phaser 试玩 iframe 在鉴权与 CSP 下加载运行
  await adminPage.goto(`${proxyOrigin}/kb/components/demos`, { waitUntil: 'networkidle' });
  assert((await adminPage.locator('iframe').count()) === 0, '试玩页初始零 iframe 预挂载');
  await adminPage.getByRole('button', { name: '运行可玩示例' }).nth(1).click();
  const deadlineFrame = Date.now() + 15_000;
  let dodgeFrame = null;
  while (Date.now() < deadlineFrame && !dodgeFrame) {
    dodgeFrame = adminPage.frames().find((f) => f.url().includes('/demos/pool-dodge/')) || null;
    if (!dodgeFrame) await adminPage.waitForTimeout(100);
  }
  assert(Boolean(dodgeFrame), '点击后挂载 Phaser iframe');
  await dodgeFrame.waitForFunction(() => window.__RILL_DEMO_STATE__ && window.__RILL_DEMO_STATE__.frames > 10, null, { timeout: 20_000 });
  assert(dodgeFrame.url().includes('/kb/demos/pool-dodge/'), 'iframe 地址带 /kb/ 前缀且携带会话 Cookie 成功加载（未被 CSP 拦截）');
  const demoDocOk = demoResponses.some((r) => r.url.includes('/kb/demos/pool-dodge/') && r.status === 200);
  assert(demoDocOk, 'demo index.html 网络响应为 200（非 401/302 登录页）', { demoResponses });
  await adminPage.getByRole('button', { name: '停止并释放画布' }).first().click();
  await adminPage.waitForFunction(() => document.querySelectorAll('iframe').length === 0);

  // 管理员在线新建页面：保存 → Git commit/push → 自动构建 → symlink 原子切换 → 无重启可访问
  const missingBefore = await adminPage.goto(`${proxyOrigin}/kb/guide/live-e2e-new-page`, { waitUntil: 'domcontentloaded' });
  assert(missingBefore?.status() === 404, '保存前新页面路由确实为 404（确保后续 200 来自新发布版本）');

  await adminPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  await adminPage.locator('.rill-admin[data-write-mode="live"]').waitFor({ state: 'visible', timeout: 15_000 });
  await adminPage.getByText('飞书在线管理', { exact: false }).first().waitFor({ state: 'visible' });
  assert(true, '/admin 自动识别线上 live 模式并展示管理员身份');

  await adminPage.getByRole('button', { name: '+ 新建页面' }).click();
  await adminPage.locator('dialog[open]').waitFor({ state: 'visible' });
  await adminPage.locator('#rill-f-title').fill('线上E2E自动发布页');
  await adminPage.locator('#rill-f-slug').fill('live-e2e-new-page');
  await adminPage.locator('#rill-f-summary').fill('线上保存后自动提交Git并切换发布版本');
  await adminPage.locator('#rill-f-content').fill('## 联调正文\n\n这是通过线上管理员后台输入的正文 LIVE_BUILD_MARKER_001。\n\n- [示例外链](https://example.com/live-ref)\n');

  console.log('[e2e:live] 提交第 1 次网页保存（触发真实构建发布）...');
  await submitModalAndWaitBuild(adminPage, '保存成功');
  assert(await adminPage.locator('.rill-admin__notice', { hasText: '后台自动同步中' }).count() === 1, '网页提示已发布上线且 GitHub 在后台自动同步（无需等待）');

  const statusAfter1 = await adminPage.evaluate(async (origin) => {
    const r = await fetch(`${origin}/kb/api/admin/status`, { credentials: 'same-origin' });
    return r.json();
  }, proxyOrigin);
  assert(statusAfter1.ok && statusAfter1.lastPublish?.buildMode === 'content-only', '正文页保存走 content-only 快路径构建（跳过 tsc / demo 重打包 / TypeDoc）', { buildMode: statusAfter1.lastPublish?.buildMode, buildDurationMs: statusAfter1.lastPublish?.buildDurationMs });

  const curRelDir = fs.realpathSync(currentLink);
  assert(
    fs.existsSync(path.join(curRelDir, 'market', 'index.html')) &&
      fs.existsSync(path.join(curRelDir, 'public', 'index.html')) &&
      fs.existsSync(path.join(curRelDir, 'market', 'api', 'classes', 'object-pool.ObjectPool.html')) &&
      fs.existsSync(path.join(curRelDir, 'market', 'demos', 'pool-dodge', 'index.html')) &&
      fs.existsSync(path.join(curRelDir, 'public', 'demos', 'pool-dodge', 'index.html')) &&
      !fs.existsSync(path.join(curRelDir, 'public', 'market')),
    '新 release 同时包含完整版 market/ 与无市场公开版 public/，公开版物理不含 market 目录且复用 API/demo 产物',
  );

  const headAfter1 = runGit(repoDir, ['rev-parse', 'HEAD']);
  assert(headAfter1 !== initialHead, '本地提交已立即 commit 且无需等待远端 push 即可返回', { headAfter1: headAfter1.slice(0, 8) });
  let remoteHeadAfter1 = '';
  const syncDeadline1 = Date.now() + 20_000;
  while (Date.now() < syncDeadline1) {
    remoteHeadAfter1 = runGit(remoteDir, ['rev-parse', 'main']);
    if (remoteHeadAfter1 === headAfter1) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert(remoteHeadAfter1 === headAfter1, '后台 Git 同步自动把提交推送到 origin/main 并与本地 HEAD 对齐', { remoteHeadAfter1: remoteHeadAfter1.slice(0, 8) });
  const filesInCommit1 = runGit(repoDir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  assert(filesInCommit1.every((f) => f.startsWith('portal/') || f.startsWith('docs/')), '线上网页保存的 commit 只包含 portal/ 与 docs/ 源文件', { filesInCommit1 });

  await adminPage.locator('a.rill-admin__notice-link', { hasText: '查看新页面' }).click();
  await adminPage.getByText('LIVE_BUILD_MARKER_001', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await adminPage.locator('.rp-sidebar-item', { hasText: '线上E2E自动发布页' }).first().waitFor({ state: 'visible', timeout: 15_000 });
  assert(kbChild.exitCode === null && kbChild.pid === originalKbPid, '发布新页面后 KB 服务进程未重启（PID 不变），新页面直接 200 渲染且侧边栏已更新');

  // 在线添加外部链接（第二次保存与发布）
  await adminPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  await adminPage.locator('.rill-admin[data-write-mode="live"]').waitFor({ state: 'visible' });
  await adminPage.getByRole('button', { name: '+ 外部链接' }).click();
  await adminPage.locator('dialog[open]').waitFor({ state: 'visible' });
  await adminPage.locator('#rill-f-title').fill('线上E2E外部链接');
  await adminPage.locator('#rill-f-url').fill('https://example.com/online-e2e-link');
  await adminPage.locator('#rill-f-summary').fill('外链自动发布验证');
  console.log('[e2e:live] 提交第 2 次网页保存（外链，触发真实构建发布）...');
  await submitModalAndWaitBuild(adminPage, '保存成功');

  // 在线编辑已有页面的源文件回填（验证 GET /api/admin/page live 路径，不重复构建）
  await adminPage.locator('#rill-admin-q').fill('线上E2E自动发布页');
  const row = adminPage.locator('tr', { hasText: '线上E2E自动发布页' });
  await row.getByRole('button', { name: '编辑' }).click();
  await adminPage.locator('dialog[open]').waitFor({ state: 'visible' });
  const loadedContent = await adminPage.locator('#rill-f-content').inputValue();
  assert(loadedContent.includes('LIVE_BUILD_MARKER_001'), 'live 模式下「编辑」从服务器仓库源 Markdown 正确回填正文');
  await adminPage.locator('button.rill-dialog__close').click();
  await adminPage.locator('dialog').waitFor({ state: 'detached' });

  await adminPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle' });
  await adminPage.locator('.rp-sidebar-item', { hasText: '线上E2E外部链接' }).first().waitFor({ state: 'visible', timeout: 15_000 });
  assert(true, '新增外部链接已发布到线上侧边栏目录树');
  const releasesLeft = fs.readdirSync(releasesDir).filter((n) => !n.startsWith('.'));
  assert(releasesLeft.includes('initial') && releasesLeft.length >= 3, '多版本 release 目录保留支持回滚', { releasesLeft });

  // Agent 编辑令牌：网页管理员生成 -> 外部无 Cookie 脚本独立保存并构建发布 -> 吊销立即失效
  await adminPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  const tokenBox = adminPage.locator('.rill-token-box');
  await tokenBox.waitFor({ state: 'visible', timeout: 15_000 });
  assert(true, '网页管理员在 /admin 可见 Agent 编辑令牌面板');

  await adminPage.getByRole('button', { name: '管理 Agent 令牌' }).click();
  await adminPage.getByRole('button', { name: '生成令牌' }).click();
  const plainLoc = adminPage.locator('.rill-token-plain');
  await plainLoc.waitFor({ state: 'visible', timeout: 15_000 });
  const agentToken = (await plainLoc.innerText()).trim();
  assert(agentToken.startsWith('rkb_pat_') && agentToken.length > 40, '浏览器生成 Agent 令牌且前缀正确');

  await adminPage.getByRole('button', { name: '我已保存，隐藏明文' }).click();
  await plainLoc.waitFor({ state: 'detached', timeout: 5000 });
  const bodyAfterHide = await adminPage.locator('body').innerText();
  assert(!bodyAfterHide.includes(agentToken), '隐藏明文后页面 DOM 不再保留令牌原文');

  const bearerH = { Authorization: `Bearer ${agentToken}` };
  const meR = await fetch(`${proxyOrigin}/kb/api/agent/me`, { headers: bearerH });
  const meJ = await meR.json();
  assert(meR.status === 200 && meJ.ok && meJ.actor?.name === '管理员张三', '无 Cookie 仅凭令牌可验证为对应管理员身份', { status: meR.status });

  const noCookieAdmin = await fetch(`${proxyOrigin}/kb/api/admin/agent-tokens`, { headers: bearerH });
  assert(noCookieAdmin.status === 401, 'Agent 令牌无会话时不能访问管理接口/自我增发', { status: noCookieAdmin.status });

  const readTokenWrite = await fetch(`${proxyOrigin}/kb/api/agent/save`, {
    method: 'POST',
    headers: { ...{ Authorization: `Bearer ${AGENT_TOKEN}` }, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'bad', url: 'https://example.com/bad' }),
  });
  assert(readTokenWrite.status === 401, '旧只读 KB_AGENT_API_TOKEN 仍不能调用保存接口', { status: readTokenWrite.status });

  console.log('[e2e:live] 使用 Agent 令牌独立保存外链（无 Cookie、触发真实构建发布）...');
  const tokenSaveR = await fetch(`${proxyOrigin}/kb/api/agent/save`, {
    method: 'POST',
    headers: { ...bearerH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'link', groupId: 'links', title: 'Agent令牌独立发布外链',
      url: 'https://example.com/agent-token-e2e', summary: '由持令牌的外部脚本独立提交发布',
    }),
  });
  const tokenSaveJ = await tokenSaveR.json();
  const authorOfTokenCommit = runGit(repoDir, ['log', '-1', '--format=%an']);
  assert(
    tokenSaveR.status === 200 && tokenSaveJ.ok && tokenSaveJ.via === 'agent-token' && tokenSaveJ.published && tokenSaveJ.gitPushScheduled && authorOfTokenCommit === '管理员张三',
    'Agent 令牌独立保存成功：作者为该管理员、立即构建发布上线并触发后台 Git 同步',
    { status: tokenSaveR.status, via: tokenSaveJ.via, buildMode: tokenSaveJ.buildMode, buildDurationMs: tokenSaveJ.buildDurationMs },
  );

  const homeWithAgentLink = await fetch(`${proxyOrigin}/kb/`, { headers: bearerH });
  const homeHtmlText = await homeWithAgentLink.text();
  assert(homeWithAgentLink.status === 200 && homeHtmlText.includes('Agent令牌独立发布外链'), '令牌保存后线上页面无需重启即包含新内容（连页面 .md 也能用同一令牌读取）');

  const expectedAfterTokenHead = runGit(repoDir, ['rev-parse', 'HEAD']);
  let remoteAfterToken = '';
  const syncDeadlineTok = Date.now() + 20_000;
  while (Date.now() < syncDeadlineTok) {
    remoteAfterToken = runGit(remoteDir, ['rev-parse', 'main']);
    if (remoteAfterToken === expectedAfterTokenHead) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert(remoteAfterToken === expectedAfterTokenHead, '令牌保存的提交也在后台自动推送到远端 Git');

  await adminPage.locator('.rill-token-list__item').first().getByRole('button', { name: '吊销' }).click();
  await adminPage.getByText('当前没有有效的 Agent 令牌。').waitFor({ state: 'visible', timeout: 10_000 });
  const afterRevokeMe = await fetch(`${proxyOrigin}/kb/api/agent/me`, { headers: bearerH });
  assert(afterRevokeMe.status === 401, '在网页上吊销令牌后，该令牌立即失效（401）');

  // 附件上传 + 粘贴提取链接端到端（弹窗上传 zip -> 一次保存随页面发布 -> 线上 zip 二进制一致）
  await adminPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  await adminPage.locator('.rill-admin[data-write-mode="live"]').waitFor({ state: 'visible' });

  // 1. 外链 URL 粘贴提取（不保存，直接取消，不触发构建）
  await adminPage.getByRole('button', { name: '+ 外部链接' }).click();
  await adminPage.locator('dialog[open]').waitFor({ state: 'visible' });
  await adminPage.locator('#rill-f-url').evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text', '[Phaser Docs](https://example.com/pasted-link-ok) 额外说明文字');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const pastedUrlVal = await adminPage.locator('#rill-f-url').inputValue();
  const pastedTitleVal = await adminPage.locator('#rill-f-title').inputValue();
  assert(pastedUrlVal === 'https://example.com/pasted-link-ok' && pastedTitleVal === 'Phaser Docs', '粘贴混杂 Markdown 文本时自动提取 URL 并回填标题', { pastedUrlVal, pastedTitleVal });
  await adminPage.getByRole('button', { name: '取消' }).click();
  await adminPage.locator('dialog').waitFor({ state: 'detached' });

  // 2. 新建页弹窗内上传 zip 附件并随页一次发布
  const zipUploadSrc = path.join(tmpRoot, 'e2e-agent-pack.zip');
  fs.copyFileSync(path.join(projectRoot, 'docs', 'public', 'skills', 'game-compass-v1.0.0.zip'), zipUploadSrc);
  await adminPage.getByRole('button', { name: '+ 新建页面' }).click();
  await adminPage.locator('dialog[open]').waitFor({ state: 'visible' });
  await adminPage.locator('#rill-f-title').fill('E2E附件上传页');
  await adminPage.locator('#rill-f-slug').fill('e2e-upload-attachment');
  await adminPage.locator('#rill-f-summary').fill('验证网页上传附件并自动插入下载链接');
  await adminPage.locator('input[aria-label="选择要上传的附件"]').setInputFiles(zipUploadSrc);
  await adminPage.locator('.rill-field__hint[role="status"]').filter({ hasText: '已写入仓库' }).waitFor({ state: 'visible', timeout: 60_000 });
  const contentAfterUpload = await adminPage.locator('#rill-f-content').inputValue();
  assert(contentAfterUpload.includes('](/attachments/e2e-agent-pack.zip)'), '上传附件成功后自动把标准下载链接片段插入正文', { snippetPresent: true });

  console.log('[e2e:live] 提交附件页保存（附件+页面一次构建发布）...');
  await submitModalAndWaitBuild(adminPage, '保存成功');
  const expectedZipBytes = fs.readFileSync(zipUploadSrc);
  const dlResp = await fetch(`${proxyOrigin}/kb/attachments/e2e-agent-pack.zip`, { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } });
  const dlBuf = Buffer.from(await dlResp.arrayBuffer());
  assert(dlResp.status === 200 && Buffer.compare(dlBuf, expectedZipBytes) === 0, '线上 zip 下载链接返回 200 且二进制内容与上传源文件逐字节一致', { status: dlResp.status, bytes: dlBuf.length });

  const newPageHtmlResp = await fetch(`${proxyOrigin}/kb/guide/e2e-upload-attachment`, { headers: { Authorization: `Bearer ${AGENT_TOKEN}`, Accept: 'text/html' } });
  const newPageHtml = await newPageHtmlResp.text();
  assert(newPageHtmlResp.status === 200 && newPageHtml.includes('href="/kb/attachments/e2e-agent-pack.zip"') && newPageHtml.includes('download="e2e-agent-pack.zip"'), '线上 HTML 页面内附件链接带 /kb 前缀与 download 下载属性且渲染正常');

  // 退出登录（同试玩台 CSRF 校验）：调用与前端相同的请求
  await adminPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  await adminPage.getByRole('button', { name: '退出飞书登录' }).waitFor({ state: 'visible' });
  const logoutResult = await adminPage.evaluate(async (origin) => {
    const s = await (await fetch(`${origin}/kb/api/auth/session`)).json();
    const r = await fetch(`${origin}/kb/auth/logout`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Wanba': 'login', 'X-Wanba-CSRF': s.csrfToken },
      body: '{}',
    });
    const s2 = await (await fetch(`${origin}/kb/api/auth/session`)).json();
    return { logoutStatus: r.status, afterAuthenticated: s2.authenticated };
  }, proxyOrigin);
  const adminMarketPage = await adminCtx.request.get(`${proxyOrigin}/kb/market/market-home`, { headers: { Accept: 'text/html' } });
  assert(adminMarketPage.status() === 200 && (await adminMarketPage.text()).includes('市场分析入口'), '在市场编辑+访问白名单中的管理员可正常访问市场分析页面', { status: adminMarketPage.status() });
  const adminMarketMd = await adminCtx.request.get(`${proxyOrigin}/kb/market/market-home.md`);
  assert(adminMarketMd.status() === 200, '市场白名单内成员可读取市场页面 Markdown', { status: adminMarketMd.status() });
  assert(logoutResult.logoutStatus === 200 && logoutResult.afterAuthenticated === false, '网页端退出飞书登录后 Cookie 与服务端会话均失效', logoutResult);
  await adminCtx.close();

  // 4. 普通员工（非 ADMIN_FEISHU_IDS）：可读不可写，后端硬拦截
  await setMockUser(EMP_OPEN_ID);
  const empCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const empPage = await makeTrackedPage(empCtx, 'employee');
  await empPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle', timeout: 60_000 });
  await empPage.locator('.rill-summary-box').waitFor({ state: 'visible' });
  await empPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle' });
  await empPage.locator('.rill-admin[data-write-mode="live"]').waitFor({ state: 'visible' });
  await empPage.getByText('普通员工，只读', { exact: false }).first().waitFor({ state: 'visible' });
  const createBtnDisabled = await empPage.getByRole('button', { name: '+ 新建页面' }).isDisabled();
  assert(createBtnDisabled, '普通员工打开 /admin 时新建/编辑按钮均禁用且显示只读说明');
  assert((await empPage.locator('.rill-token-box').count()) === 0, '普通员工页面完全不渲染 Agent 令牌管理面板');
  const empDirectSave = await empPage.evaluate(async (origin) => {
    const s = await (await fetch(`${origin}/kb/api/auth/session`)).json();
    const r = await fetch(`${origin}/kb/api/admin/save`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Wanba': 'admin', 'X-Wanba-CSRF': s.csrfToken },
      body: JSON.stringify({ kind: 'link', groupId: 'links', title: '越权外链', url: 'https://evil.example' }),
    });
    return { status: r.status, body: await r.json() };
  }, proxyOrigin);
  assert(empDirectSave.status === 403, '普通员工绕过前端直接调用保存 API 仍被后端 403 拒绝', { status: empDirectSave.status });
  assert(!runGit(repoDir, ['show', 'HEAD:portal/catalog.json']).includes('evil.example'), '越权请求未写入仓库 catalog');

  // 普通员工李四不在市场授权白名单中 → 市场分析网页与 .md 均 403，首页无市场链接，旧只读 token 也不能读市场文件
  const empMarketPage = await empCtx.request.get(`${proxyOrigin}/kb/market/market-home`, { headers: { Accept: 'text/html' } });
  assert(empMarketPage.status() === 403, '不在市场白名单中的登录员工访问市场 HTML 返回 403', { status: empMarketPage.status() });
  const empMarketMd = await empCtx.request.get(`${proxyOrigin}/kb/market/market-home.md`);
  assert(empMarketMd.status() === 403 && !(await empMarketMd.text()).includes('游戏投放'), '白名单外员工读取市场 .md 同样 403 且不返回正文', { status: empMarketMd.status() });
  const empHomeHtml = await (await empCtx.request.get(`${proxyOrigin}/kb/`)).text();
  assert(!empHomeHtml.includes('/kb/market/'), '非团队成员拿到的 public 首页不含任何市场链接', {});
  const bearerOnMarket = await fetch(`${proxyOrigin}/kb/market/market-home.md`, { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } });
  assert(bearerOnMarket.status === 401, '旧只读 KB_AGENT_API_TOKEN 访问受限市场 Markdown 返回 401', { status: bearerOnMarket.status });
  await empCtx.close();

  // 仅市场编辑授权（非 ADMIN_FEISHU_IDS 全站管理员，模拟李翠贤/赵钰）：/admin 只展示市场分组且可打开编辑弹窗
  await setMockUser(MKT_ONLY_EDITOR_OPEN_ID);
  const mkEdCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const mkEdPage = await makeTrackedPage(mkEdCtx, 'market-only-editor');
  await mkEdPage.goto(`${proxyOrigin}/kb/admin`, { waitUntil: 'networkidle', timeout: 60_000 });
  await mkEdPage.getByText('市场授权编辑（仅市场分析）', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
  assert(await mkEdPage.getByRole('button', { name: '+ 新建页面' }).isEnabled() && (await mkEdPage.getByRole('button', { name: '+ 外部链接' }).isDisabled()), '仅市场编辑者「+ 新建页面」可用而「+ 外部链接」禁用', {});
  const mkEdTableText = await mkEdPage.locator('.rill-admin__table').innerText();
  assert(mkEdTableText.includes('市场分析入口') && !mkEdTableText.includes('置顶文档'), '仅市场编辑者在 /admin 目录表只看到市场分组、看不到开发指南条目', { preview: mkEdTableText.slice(0, 120) });
  await mkEdPage.locator('tr', { hasText: '市场分析入口' }).first().getByRole('button', { name: '编辑' }).click();
  await mkEdPage.locator('dialog[open]').waitFor({ state: 'visible', timeout: 15_000 });
  const groupOptions = await mkEdPage.locator('#rill-f-group option').evaluateAll((opts) => opts.map((o) => o.value));
  assert(groupOptions.length >= 5 && groupOptions.every((v) => v.startsWith('market')), '编辑弹窗回填市场源文件成功且分组下拉只有市场分组', { groupOptions });
  await mkEdPage.locator('button.rill-dialog__close').click();
  await mkEdPage.locator('dialog').waitFor({ state: 'detached' });
  await mkEdCtx.close();

  // 5. 管理员但手机 UA：与试玩台一致只读
  await setMockUser(ADMIN_OPEN_ID);
  const mobCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  const mobPage = await makeTrackedPage(mobCtx, 'mobile-admin');
  await mobPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle', timeout: 60_000 });
  await mobPage.locator('.rill-summary-box').waitFor({ state: 'visible' });
  const mobSess = await mobPage.evaluate(async (origin) => await (await fetch(`${origin}/kb/api/auth/session`)).json(), proxyOrigin);
  assert(mobSess.authenticated === true && mobSess.isAdmin === false && mobSess.writeBlockedReason.includes('移动端只读'), '管理员账号在手机浏览器上仍按试玩台规则只读', { reason: mobSess.writeBlockedReason });
  await mobCtx.close();

  // 6. 管理员但在内网非受管 PC 网段（IP 10.9.9.9 在 ALLOWED_CIDRS 但不在 PC_IPS）
  const nonPcCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    extraHTTPHeaders: { 'x-e2e-sim-ip': '10.9.9.9' },
  });
  const nonPcPage = await makeTrackedPage(nonPcCtx, 'non-pc-admin');
  await nonPcPage.goto(`${proxyOrigin}/kb/`, { waitUntil: 'networkidle', timeout: 60_000 });
  await nonPcPage.locator('.rill-summary-box').waitFor({ state: 'visible' });
  const nonPcSess = await nonPcPage.evaluate(async (origin) => await (await fetch(`${origin}/kb/api/auth/session`)).json(), proxyOrigin);
  assert(nonPcSess.authenticated === true && nonPcSess.isAdmin === false && nonPcSess.writeBlockedReason.includes('PC_IPS'), '内网非 PC_IPS 网段的登录管理员同样无写权限', { reason: nonPcSess.writeBlockedReason });
  await nonPcCtx.close();

  // 外部直接 push 到 GitHub（bare origin）→ 周期 reconcile 自动拉取、双视图构建并原子切 current，无需任何 save
  const externalCloneDir = path.join(tmpRoot, 'external-push-clone');
  runGit(tmpRoot, ['clone', remoteDir.replace(/\\/g, '/'), externalCloneDir]);
  runGit(externalCloneDir, ['config', 'user.name', 'External Git Agent']);
  runGit(externalCloneDir, ['config', 'user.email', 'external-agent@example.com']);
  const gitPushMarker = 'EXTERNAL_GIT_PUSH_AUTO_PUBLISH_001';
  const externalPlan = planSavePayload(
    {
      kind: 'page',
      groupId: 'guide',
      slug: 'external-git-auto-page',
      title: '外部推送自动上线页',
      summary: '验证直接推 Git 后周期 reconcile 自动上线',
      content: `## 外部 Git 推送自动发布\n\n${gitPushMarker}\n`,
    },
    externalCloneDir,
  );
  for (const f of externalPlan.files) fs.writeFileSync(path.join(externalCloneDir, f.path), f.content, 'utf8');
  runGit(externalCloneDir, ['add', '-A', '--', ...externalPlan.writtenFiles]);
  runGit(externalCloneDir, ['commit', '-m', 'docs(guide): external git push auto publish page']);
  runGit(externalCloneDir, ['push', 'origin', 'main']);

  const externalRemoteSha = runGit(externalCloneDir, ['rev-parse', 'HEAD']);
  const gitAutoDeadline = Date.now() + 90_000;
  let gitAutoLive = false;
  let lastGitProbe = null;
  while (Date.now() < gitAutoDeadline) {
    const pageRes = await fetch(`${proxyOrigin}/kb/guide/external-git-auto-page.md`, {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    }).catch(() => null);
    const pageText = pageRes ? await pageRes.text() : '';
    const stateRaw = fs.existsSync(path.join(dataDir, 'publish-state.json'))
      ? JSON.parse(fs.readFileSync(path.join(dataDir, 'publish-state.json'), 'utf8'))
      : null;
    const localHead = runGit(repoDir, ['rev-parse', 'HEAD']);
    lastGitProbe = {
      httpStatus: pageRes?.status || 0,
      localHead,
      publishSha: stateRaw?.gitCommitSha || '',
      publishBy: stateRaw?.by || '',
    };
    if (
      pageRes?.status === 200 &&
      pageText.includes(gitPushMarker) &&
      localHead === externalRemoteSha &&
      stateRaw?.gitCommitSha === externalRemoteSha
    ) {
      gitAutoLive = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  assert(gitAutoLive, '直接 push 到 GitHub 后周期 reconcile 自动拉取并构建切换 release，无需 save 即上线且本地/远端 SHA 对齐', lastGitProbe);
  const curAfterGitPush = fs.realpathSync(currentLink);
  assert(
    fs.existsSync(path.join(curAfterGitPush, 'market', 'guide', 'external-git-auto-page.html')) &&
      fs.existsSync(path.join(curAfterGitPush, 'public', 'guide', 'external-git-auto-page.html')),
    'Git push 自动发布的 release 在 market/ 与 public/ 双视图中均包含该页面',
  );
  assert(kbChild.exitCode === null && kbChild.pid === originalKbPid, 'Git push 自动上线过程 KB 服务进程未重启（PID 不变）');
  const finalPublishState = JSON.parse(fs.readFileSync(path.join(dataDir, 'publish-state.json'), 'utf8'));
  assert(finalPublishState.by === 'git-reconcile', '本次 release 由内置 reconcile 自动构建发布（记录于 publish-state.json）', { by: finalPublishState.by });

  const cleanConsole = report.consoleErrors.filter(
    (e) =>
      !e.includes('favicon') &&
      !(e.startsWith('[admin]') && e.includes('status of 404 (Not Found)')) &&
      !(e.startsWith('[employee]') && e.includes('status of 403 (Forbidden)')),
  );
  assert(!report.consoleErrors.some((e) => e.includes('Refused to') || e.includes('Content Security Policy')), '无任何 CSP 拦截日志');
  assert(report.pageErrors.length === 0 && cleanConsole.length === 0, '全流程（登录/搜索/试玩/多次构建/权限拒绝）零未捕获异常、零非预期控制台错误', {
    consoleErrors: cleanConsole,
    pageErrors: report.pageErrors,
  });
} catch (error) {
  failed = true;
  report.failure = String(error?.stack || error);
  report.kbLogsTail = kbLogs.join('').slice(-8000);
  console.error(error);
  if (report.kbLogsTail) console.error('--- KB logs tail ---\n', report.kbLogsTail.slice(-4000));
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  if (kbChild && kbChild.exitCode === null) {
    try {
      kbChild.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  await closeServer(proxyServer);
  await closeServer(mockFeishu?.server);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    report.cleanupDone = !fs.existsSync(tmpRoot);
  } catch (err) {
    report.cleanupDone = false;
    report.cleanupError = String(err);
  }
  const outDir = path.join(projectRoot, 'verification');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'live-server-e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

if (failed || !report.cleanupDone) {
  if (!failed && !report.cleanupDone) console.error('临时目录清理未完成:', report.cleanupError);
  process.exit(1);
}
console.log(`[e2e:live] 全部 ${report.checks.length} 项断言通过，临时环境已清理（cleanupDone=${report.cleanupDone}）`);
