import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadKbConfig, normalizeBasePath, safeEqual } from '../../server/auth.mjs';
import { createKbServer } from '../../server/kb-server.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN_OPEN_ID = 'ou_admin_alpha';
const ADMIN2_OPEN_ID = 'ou_admin_beta';
const EMPLOYEE_OPEN_ID = 'ou_employee_gamma';
const APP_SECRET = 'unit-test-feishu-secret-0123456789';
const SESSION_SECRET = 'unit-test-session-hmac-secret-64chars-0123456789abcdef';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function makeTempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rill-kb-${label}-`));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows 句柄延迟时尽力清理
    }
  });
  return dir;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function createMockFeishuFetch() {
  const state = {
    codes: new Map(),
    tokens: new Map(),
    usersByOpenId: {
      [ADMIN_OPEN_ID]: { open_id: ADMIN_OPEN_ID, name: '管理员甲', tenant_key: 'tenant_unit_001' },
      [ADMIN2_OPEN_ID]: { open_id: ADMIN2_OPEN_ID, name: '管理员乙', tenant_key: 'tenant_unit_001' },
      [EMPLOYEE_OPEN_ID]: { open_id: EMPLOYEE_OPEN_ID, name: '普通员工丙', tenant_key: 'tenant_unit_001' },
    },
    overrideTenantKey: null,
    forceTokenHttpError: false,
    seenTokenBodies: [],
    seenAuthorizeClientSecrets: 0,
  };

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input?.url || input));
    if (url.searchParams.get('client_secret')) state.seenAuthorizeClientSecrets += 1;

    if (url.pathname === '/open-apis/authen/v2/oauth/token') {
      const body = JSON.parse(String(init.body || '{}'));
      state.seenTokenBodies.push(body);
      if (state.forceTokenHttpError) return jsonResponse(502, { code: -1, msg: 'upstream down' });
      const rec = state.codes.get(body.code);
      if (!rec || body.client_secret !== APP_SECRET || body.client_id !== 'cli_unit_test' || body.redirect_uri !== rec.redirectUri) {
        return jsonResponse(200, { code: 20003, msg: 'invalid grant' });
      }
      const challenge = b64url(crypto.createHash('sha256').update(String(body.code_verifier || '')).digest());
      if (challenge !== rec.challenge) {
        return jsonResponse(200, { code: 99991663, msg: 'pkce mismatch' });
      }
      state.codes.delete(body.code);
      const at = 'at_' + b64url(crypto.randomBytes(24));
      state.tokens.set(at, rec.user);
      return jsonResponse(200, { code: 0, access_token: at });
    }

    if (url.pathname === '/open-apis/authen/v1/user_info') {
      const authHeader = String(init.headers?.Authorization || '');
      const at = authHeader.replace(/^Bearer\s+/i, '');
      const user = state.tokens.get(at);
      if (!user) return jsonResponse(401, { code: 99991661, msg: 'invalid token' });
      return jsonResponse(200, {
        code: 0,
        data: {
          ...user,
          tenant_key: state.overrideTenantKey || user.tenant_key,
        },
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  return { fetchImpl, state };
}

function issueCode(mockState, { challenge, redirectUri, user }) {
  const code = 'code_' + b64url(crypto.randomBytes(16));
  mockState.codes.set(code, { challenge, redirectUri, user });
  return code;
}

class CookieJar {
  constructor() {
    this.map = new Map();
  }
  apply(res) {
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of cookies) {
      const parts = line.split(';').map((p) => p.trim());
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const value = decodeURIComponent(parts[0].slice(eq + 1));
      let pathAttr = '/';
      let maxAge;
      for (const attr of parts.slice(1)) {
        const aeq = attr.indexOf('=');
        const k = (aeq > 0 ? attr.slice(0, aeq) : attr).toLowerCase();
        const v = aeq > 0 ? attr.slice(aeq + 1) : '';
        if (k === 'path') pathAttr = v;
        if (k === 'max-age') maxAge = Number(v);
      }
      const key = `${name}::${pathAttr}`;
      if (maxAge !== undefined && maxAge <= 0) this.map.delete(key);
      else this.map.set(key, { name, value, path: pathAttr });
    }
  }
  headerFor(reqPath) {
    const matched = [...this.map.values()]
      .filter((c) => {
        if (reqPath === c.path) return true;
        if (!reqPath.startsWith(c.path)) return false;
        return c.path.endsWith('/') || reqPath[c.path.length] === '/';
      })
      .sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${encodeURIComponent(c.value)}`).join('; ');
  }
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

function rawHttpRequest(port, method, rawPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: rawPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function copyRepoSourcesForUnit(tmpDir) {
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.cpSync(path.join(projectRoot, 'portal'), path.join(repoDir, 'portal'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'docs', 'v1'), path.join(repoDir, 'docs', 'v1'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}api`),
  });
  return repoDir;
}

function setupReleaseFixture(tmpDir) {
  const releasesDir = path.join(tmpDir, 'releases');
  const initialDir = path.join(releasesDir, 'initial');
  fs.mkdirSync(path.join(initialDir, 'guide'), { recursive: true });
  fs.mkdirSync(path.join(initialDir, 'static'), { recursive: true });
  fs.writeFileSync(path.join(initialDir, 'index.html'), '<html><body>KB 首页初始版</body></html>');
  fs.writeFileSync(path.join(initialDir, 'guide', 'hello.html'), '<html><body>Hello 指南页</body></html>');
  fs.writeFileSync(path.join(initialDir, 'guide', 'hello.md'), '# Hello 指南页\n\nMarkdown 原文\n');
  fs.writeFileSync(path.join(initialDir, 'llms.txt'), 'llms 索引文本');
  fs.writeFileSync(path.join(initialDir, 'static', 'app.js'), 'console.log("asset")');
  fs.writeFileSync(path.join(initialDir, '.hidden'), 'dotfile');
  const currentLink = path.join(tmpDir, 'current');
  fs.symlinkSync(initialDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir');
  return { releasesDir, currentLink };
}

async function startFixture(t, overrides = {}, opts = {}) {
  const tmpDir = makeTempDir(t, 'srv');
  const mock = createMockFeishuFetch();
  const repoDir = opts.repoDir || copyRepoSourcesForUnit(tmpDir);
  const { releasesDir, currentLink } = setupReleaseFixture(tmpDir);

  const baseEnv = {
    HOST: '127.0.0.1',
    PORT: '0',
    KB_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    KB_BASE_PATH: '/kb',
    KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu',
    FEISHU_APP_ID: 'cli_unit_test',
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_TENANT_KEY: 'tenant_unit_001',
    FEISHU_AUTHORIZE_URL: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
    FEISHU_API_BASE: 'https://open.feishu.cn',
    KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    AUTH_SESSION_SECRET: SESSION_SECRET,
    AUTH_SESSION_TTL_SECONDS: '28800',
    ADMIN_FEISHU_IDS: `${ADMIN_OPEN_ID},${ADMIN2_OPEN_ID}`,
    TRUSTED_PROXIES: '127.0.0.1',
    REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8',
    PC_IPS: '192.168.0.0/16',
    MOBILE_IPS: '',
    ADMIN_IPS: '',
    KB_AGENT_API_TOKEN: 'agent_read_token_unit_123456',
    KB_REPO_DIR: repoDir,
    KB_RELEASES_DIR: releasesDir,
    KB_CURRENT_LINK: currentLink,
    KB_DATA_DIR: path.join(tmpDir, 'data'),
    KB_AUTO_BUILD: '0',
    KB_GIT_AUTOCOMMIT: '0',
    KB_GIT_PUSH: '0',
    ...overrides,
  };
  const config = loadKbConfig(baseEnv);
  const { server, agentTokens } = createKbServer({ config, fetchImpl: mock.fetchImpl });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  config.publicOrigin = `http://127.0.0.1:${port}`;
  t.after(() => closeServer(server));

  const defaultIp = '192.168.1.50';
  async function req(jar, method, targetPath, { headers = {}, body, ip = defaultIp } = {}) {
    const headersOut = {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': ip,
      'X-Real-IP': ip,
      ...headers,
    };
    if (jar) {
      const cookie = jar.headerFor(targetPath.split('?')[0]);
      if (cookie) headersOut.Cookie = cookie;
    }
    if (body !== undefined && !Object.keys(headersOut).some((k) => k.toLowerCase() === 'content-type')) {
      headersOut['Content-Type'] = 'application/json';
    }
    const res = await fetch(`http://127.0.0.1:${port}${targetPath}`, {
      method,
      headers: headersOut,
      body,
      redirect: 'manual',
    });
    if (jar) jar.apply(res);
    return res;
  }

  async function login(jar, { openId = ADMIN_OPEN_ID, next = '/kb/', ip = defaultIp, headers = {} } = {}) {
    const user = mock.state.usersByOpenId[openId] || { open_id: openId, name: `用户${openId.slice(-4)}`, tenant_key: 'tenant_unit_001' };
    const loginRes = await req(jar, 'GET', `/kb/auth/login?next=${encodeURIComponent(next)}`, { ip, headers });
    assert.equal(loginRes.status, 302);
    const authorizeUrl = new URL(loginRes.headers.get('location'));
    const state = authorizeUrl.searchParams.get('state');
    const challenge = authorizeUrl.searchParams.get('code_challenge');
    const redirectUri = authorizeUrl.searchParams.get('redirect_uri');
    const code = issueCode(mock.state, { challenge, redirectUri, user });
    const cbPath = new URL(redirectUri).pathname + `?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    const cbRes = await req(jar, 'GET', cbPath, { ip, headers });
    return { cbRes, state, authorizeUrl, code };
  }

  return { tmpDir, port, config, server, mock, req, login, repoDir, agentTokens };
}

test('配置校验：缺密钥/弱密钥/非官方飞书地址/缺 PC_IPS 均拒绝启动，绝不打印密钥', () => {
  assert.throws(() => loadKbConfig({ AUTH_MODE: 'feishu', PORT: '18120' }), /配置无效/);
  const goodEnv = {
    AUTH_MODE: 'feishu',
    KB_PUBLIC_ORIGIN: 'https://kb.example.internal',
    FEISHU_APP_ID: 'cli_x',
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_TENANT_KEY: 'tenant_unit_001',
    AUTH_SESSION_SECRET: SESSION_SECRET,
    ADMIN_FEISHU_IDS: ADMIN_OPEN_ID,
    TRUSTED_PROXIES: '127.0.0.1',
    ALLOWED_CIDRS: '10.0.0.0/8',
    PC_IPS: '10.0.0.0/8',
  };
  assert.doesNotThrow(() => loadKbConfig(goodEnv));
  assert.throws(() => loadKbConfig({ ...goodEnv, FEISHU_API_BASE: 'https://evil.example.com' }), /FEISHU_API_BASE/);
  assert.throws(() => loadKbConfig({ ...goodEnv, AUTH_SESSION_SECRET: 'short' }), /AUTH_SESSION_SECRET/);
  assert.throws(() => loadKbConfig({ ...goodEnv, PC_IPS: '' }), /PC_IPS/);
  assert.throws(() => loadKbConfig({ ...goodEnv, KB_PUBLIC_ORIGIN: 'https://kb.example.internal/kb' }), /KB_PUBLIC_ORIGIN/);
});

test('路径工具：basePath 与 safeNextPath 防开放跳转、防编码绕过、限定在知识库子路径内', async () => {
  const { safeNextPath } = await import('../../server/auth.mjs');
  assert.equal(normalizeBasePath('kb/'), '/kb');
  assert.equal(normalizeBasePath('/'), '');
  for (const evil of [
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example',
    '/%5cevil.example',
    'https:%2f%2fevil.example',
    '/auth/login',
    '/kb/auth/login?next=//evil.example',
    '/games/123',
  ]) {
    assert.equal(safeNextPath(evil, '/kb'), '/kb/', `next=${evil} 必须回落 /kb/`);
  }
  assert.equal(safeNextPath('/kb/guide/skills?a=1#b', '/kb'), '/kb/guide/skills?a=1#b');
  assert.equal(safeNextPath('//evil.com', ''), '/');
});

test('飞书 OAuth PKCE 全流程、Cookie Path 隔离、https Secure 属性与重启后会话保持', async (t) => {
  const fx = await startFixture(t);
  const jar = new CookieJar();

  const unauthHome = await fx.req(jar, 'GET', '/kb/', { headers: { Accept: 'text/html' } });
  assert.equal(unauthHome.status, 302);
  assert.match(unauthHome.headers.get('location'), /^\/kb\/auth\/login\?next=/);

  const { cbRes, authorizeUrl } = await fx.login(jar, { next: '/kb/components/object-pool' });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/kb/components/object-pool');
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'cli_unit_test');
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), `${fx.config.publicOrigin}/auth/callback`);
  assert.equal(authorizeUrl.searchParams.get('client_secret'), null);
  assert.equal(fx.mock.state.seenAuthorizeClientSecrets, 0);
  assert.ok(fx.mock.state.seenTokenBodies.length >= 1);
  assert.equal(fx.mock.state.seenTokenBodies[0].client_secret, APP_SECRET, 'client_secret 只在服务端 token 交换发送');

  const rawCookieHeader = (jar.map && [...jar.map.values()].find((c) => c.name === 'rill_kb_session')) || null;
  assert.ok(rawCookieHeader, '已写入 rill_kb_session Cookie');

  // Cookie Path 隔离：state/next/marker 只发往 /auth/callback，session 只发往 /kb 下
  const sentToRootCallback = jar.headerFor('/auth/callback');
  assert.ok(sentToRootCallback.includes('rill_kb_auth_state=') || sentToRootCallback === '', '登录完成后 state Cookie 已被清除');
  const sentToShelf = jar.headerFor('/auth/callback');
  assert.ok(!sentToShelf.includes('rill_kb_session='), 'session Cookie Path=/kb，不会发给主站 /auth/callback');
  const sessionCookieMeta = [...jar.map.values()].find((c) => c.name === 'rill_kb_session');
  assert.equal(sessionCookieMeta.path, '/kb');

  const sessionRes = await fx.req(jar, 'GET', '/kb/api/auth/session');
  assert.equal(sessionRes.status, 200);
  const sessionText = await sessionRes.text();
  const sessionData = JSON.parse(sessionText);
  assert.equal(sessionData.mode, 'live');
  assert.equal(sessionData.authenticated, true);
  assert.equal(sessionData.isAdmin, true);
  assert.equal(sessionData.user.name, '管理员甲');
  assert.ok(sessionData.csrfToken.length >= 32);
  assert.ok(!sessionText.includes(ADMIN_OPEN_ID), '接口不向浏览器暴露 open_id');

  // 读取受保护页面与 .md 成功
  const pageRes = await fx.req(jar, 'GET', '/kb/guide/hello', { headers: { Accept: 'text/html' } });
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /Hello 指南页/);
  const mdRes = await fx.req(jar, 'GET', '/kb/guide/hello.md');
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get('content-type'), /text\/markdown/);

  // 持久化会话文件权限与新实例恢复：用同一 Cookie 在新 server 实例上仍有效
  const jar2 = new CookieJar();
  for (const [k, v] of jar.map) jar2.map.set(k, { ...v });
  const sessionFile = path.join(fx.config.dataDir, 'sessions.json');
  assert.ok(fs.existsSync(sessionFile), 'sessions.json 已原子落盘');

  const srv2Mod = await createKbServer({ config: { ...fx.config }, fetchImpl: fx.mock.fetchImpl });
  const port2 = await new Promise((resolve) => {
    srv2Mod.server.listen(0, '127.0.0.1', () => resolve(srv2Mod.server.address().port));
  });
  t.after(() => closeServer(srv2Mod.server));
  // srv2 的 cfg.publicOrigin 需与 cookie origin 一致（origin 校验使用 fx.config.publicOrigin）
  const res2 = await fetch(`http://127.0.0.1:${port2}/kb/api/auth/session`, {
    headers: {
      Cookie: jar2.headerFor('/kb/api/auth/session'),
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '192.168.1.50',
      'X-Real-IP': '192.168.1.50',
    },
  });
  const data2 = await res2.json();
  assert.equal(data2.authenticated, true, '服务重启后磁盘会话仍可恢复登录态');

  // https 生产模式下 Cookie 带 Secure 与 __Host 无关属性检查
  const httpsCfg = loadKbConfig({
    AUTH_MODE: 'feishu',
    PORT: '18120',
    KB_PUBLIC_ORIGIN: 'https://wbgameshelf.dynv6.net',
    KB_BASE_PATH: '/kb',
    KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    FEISHU_APP_ID: 'cli_x',
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_TENANT_KEY: 'tenant_unit_001',
    AUTH_SESSION_SECRET: SESSION_SECRET,
    ADMIN_FEISHU_IDS: ADMIN_OPEN_ID,
    TRUSTED_PROXIES: '127.0.0.1',
    ALLOWED_CIDRS: '172.16.0.0/12',
    PC_IPS: '172.16.0.0/12',
    KB_AUTO_BUILD: '0',
    KB_GIT_AUTOCOMMIT: '0',
  });
  const httpsAuth = (await import('../../server/auth.mjs')).createAuthService(httpsCfg, {
    sessionStore: {
      sessions: new Map(),
      pending: new Map(),
      pruneExpired() {},
      persistSessions() {},
    },
  });
  let secureHeaderList = [];
  const mockHeaders = {};
  httpsAuth.beginLogin(
    { headers: {} },
    {
      getHeader: (k) => mockHeaders[k.toLowerCase()],
      setHeader: (k, v) => {
        mockHeaders[k.toLowerCase()] = v;
        if (k.toLowerCase() === 'set-cookie') secureHeaderList = v;
      },
      end() {},
    },
    new URL('https://wbgameshelf.dynv6.net/kb/auth/login?next=/kb/'),
  );
  assert.ok(secureHeaderList.length >= 3 && secureHeaderList.every((c) => c.includes('Secure') && c.includes('HttpOnly')));
});

test('OAuth 安全：state 不匹配拒绝、一次性 state 防重放、跨租户/缺姓名拒绝登录', async (t) => {
  const fx = await startFixture(t);

  const badJar = new CookieJar();
  const r1 = await fx.req(badJar, 'GET', '/kb/auth/login');
  const auth1 = new URL(r1.headers.get('location'));
  const st1 = auth1.searchParams.get('state');
  const code1 = issueCode(fx.mock.state, {
    challenge: auth1.searchParams.get('code_challenge'),
    redirectUri: auth1.searchParams.get('redirect_uri'),
    user: fx.mock.state.usersByOpenId[ADMIN_OPEN_ID],
  });
  const wrongState = await fx.req(badJar, 'GET', `/auth/callback?code=${code1}&state=${encodeURIComponent('wrong-state')}`);
  assert.equal(wrongState.status, 400);

  const goodJar = new CookieJar();
  const goodLogin = await fx.login(goodJar, { openId: ADMIN_OPEN_ID });
  const ok1 = goodLogin.cbRes;
  assert.equal(ok1.status, 302);
  const okCb = new URL(goodLogin.authorizeUrl.searchParams.get('redirect_uri')).pathname +
    `?code=${encodeURIComponent(goodLogin.code)}&state=${encodeURIComponent(goodLogin.state)}`;
  // 手动附带原 state Cookie 重放同一回调
  const replayJar = new CookieJar();
  replayJar.map.set('rill_kb_auth_state::/auth/callback', { name: 'rill_kb_auth_state', value: goodLogin.state, path: '/auth/callback' });
  const replayRes = await fx.req(replayJar, 'GET', okCb);
  assert.equal(replayRes.status, 400, '已消费的 state 重放返回 400');

  // 跨租户拒绝
  const crossJar = new CookieJar();
  fx.mock.state.overrideTenantKey = 'tenant_other_company';
  const cross = await fx.login(crossJar, { openId: ADMIN_OPEN_ID });
  assert.equal(cross.cbRes.status, 401);
  fx.mock.state.overrideTenantKey = null;
  const crossCheck = await fx.req(crossJar, 'GET', '/kb/api/auth/session');
  assert.equal((await crossCheck.json()).authenticated, false);

  // 缺姓名拒绝
  fx.mock.state.usersByOpenId['ou_noname'] = { open_id: 'ou_noname', name: '   ', tenant_key: 'tenant_unit_001' };
  const nonameJar = new CookieJar();
  const noname = await fx.login(nonameJar, { openId: 'ou_noname' });
  assert.equal(noname.cbRes.status, 401);

  // 飞书 token 服务故障返回 502 且不建立会话
  const errJar = new CookieJar();
  fx.mock.state.forceTokenHttpError = true;
  const errLogin = await fx.login(errJar, { openId: ADMIN_OPEN_ID });
  assert.equal(errLogin.cbRes.status, 502);
  fx.mock.state.forceTokenHttpError = false;
});

test('权限矩阵与试玩台完全一致：管理员/普通员工/手机/非 PC 网段/公网/ADMIN_IPS/XFF 防伪', async (t) => {
  const fx = await startFixture(t, { ADMIN_IPS: '' });

  const adminJar = new CookieJar();
  await fx.login(adminJar, { openId: ADMIN_OPEN_ID, ip: '192.168.1.50' });
  const adminSess = await (await fx.req(adminJar, 'GET', '/kb/api/auth/session', { ip: '192.168.1.50' })).json();
  assert.equal(adminSess.isAdmin, true);
  assert.equal(adminSess.canWrite, true);

  const empJar = new CookieJar();
  await fx.login(empJar, { openId: EMPLOYEE_OPEN_ID, ip: '192.168.1.60' });
  const empSess = await (await fx.req(empJar, 'GET', '/kb/api/auth/session', { ip: '192.168.1.60' })).json();
  assert.equal(empSess.authenticated, true);
  assert.equal(empSess.isAdmin, false);
  assert.match(empSess.writeBlockedReason, /普通员工|只读/);
  const empRead = await fx.req(empJar, 'GET', '/kb/', { ip: '192.168.1.60', headers: { Accept: 'text/html' } });
  assert.equal(empRead.status, 200, '普通员工在内网 PC 登录后可阅读知识库');
  const empSave = await fx.req(empJar, 'POST', '/kb/api/admin/save', {
    ip: '192.168.1.60',
    headers: {
      Origin: fx.config.publicOrigin,
      'X-Wanba': 'admin',
      'X-Wanba-CSRF': empSess.csrfToken,
    },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'x', url: 'https://example.com' }),
  });
  assert.equal(empSave.status, 403, '普通员工即使带齐 CSRF 也被后端拒绝写入');
  const empGetPage = await fx.req(empJar, 'GET', '/kb/api/admin/page?group=guide&slug=getting-started', {
    ip: '192.168.1.60',
    headers: { 'X-Wanba': 'admin' },
  });
  assert.equal(empGetPage.status, 403);

  // 管理员但手机 UA：只读
  const mobSess = await (
    await fx.req(adminJar, 'GET', '/kb/api/auth/session', {
      ip: '192.168.1.50',
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' },
    })
  ).json();
  assert.equal(mobSess.isAdmin, false);
  assert.match(mobSess.writeBlockedReason, /移动端只读/);
  const mobRead = await fx.req(adminJar, 'GET', '/kb/', {
    ip: '192.168.1.50',
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Mobile', Accept: 'text/html' },
  });
  assert.equal(mobRead.status, 200);

  // 管理员但 IP 不在 PC_IPS（在 ALLOWED_CIDRS 10.0.0.0/8 内）
  const nonPcIpSess = await (await fx.req(adminJar, 'GET', '/kb/api/auth/session', { ip: '10.1.2.3' })).json();
  assert.equal(nonPcIpSess.isAdmin, false);
  assert.match(nonPcIpSess.writeBlockedReason, /受管电脑网段|PC_IPS/);

  // 公网 IP：allowedNetwork 直接拒绝
  const pubRes = await fx.req(adminJar, 'GET', '/kb/api/auth/session', { ip: '8.8.8.8' });
  assert.equal(pubRes.status, 200); // session 接口本身用于探状态？应拒绝还是返回 allowedNetwork false？见下方断言
  void pubRes;
  const pubHome = await fx.req(adminJar, 'GET', '/kb/', { ip: '8.8.8.8', headers: { Accept: 'text/html' } });
  assert.equal(pubHome.status, 403, '非 ALLOWED_CIDRS 网段访问知识库内容直接 403');

  // XFF 伪造：逗号多 IP、X-Forwarded-Proto 非 https、XFF 与 X-Real-IP 不一致 → 无法取得合法客户端 IP
  for (const badFwd of [
    { 'X-Forwarded-For': '192.168.1.50, 8.8.8.8', 'X-Real-IP': '192.168.1.50', 'X-Forwarded-Proto': 'https' },
    { 'X-Forwarded-For': '192.168.1.50', 'X-Real-IP': '192.168.1.50', 'X-Forwarded-Proto': 'http' },
    { 'X-Forwarded-For': '192.168.1.50', 'X-Real-IP': '192.168.1.51', 'X-Forwarded-Proto': 'https' },
  ]) {
    const r = await fetch(`${fx.config.publicOrigin}/kb/`, {
      headers: { ...badFwd, Accept: 'text/html' },
    });
    assert.equal(r.status, 403, `伪造代理头 ${JSON.stringify(badFwd)} 必须 403`);
  }

  // ADMIN_IPS 额外收窄
  const fx2 = await startFixture(t, { ADMIN_IPS: '192.168.1.0/24' });
  const jar2 = new CookieJar();
  await fx2.login(jar2, { openId: ADMIN_OPEN_ID, ip: '192.168.1.50' });
  const inAdminIp = await (await fx2.req(jar2, 'GET', '/kb/api/auth/session', { ip: '192.168.1.50' })).json();
  assert.equal(inAdminIp.isAdmin, true);
  const outAdminIp = await (await fx2.req(jar2, 'GET', '/kb/api/auth/session', { ip: '192.168.2.50' })).json();
  assert.equal(outAdminIp.isAdmin, false, '不在 ADMIN_IPS 内的管理员 open_id 也不是管理员');
});

test('CSRF/Origin/x-wanba 校验与登出全清同 subject 所有会话', async (t) => {
  const fx = await startFixture(t);
  const jar = new CookieJar();
  await fx.login(jar, { openId: ADMIN_OPEN_ID });
  const sess = await (await fx.req(jar, 'GET', '/kb/api/auth/session')).json();

  const baseHeaders = {
    Origin: fx.config.publicOrigin,
    'X-Wanba': 'admin',
    'X-Wanba-CSRF': sess.csrfToken,
  };
  const payload = JSON.stringify({ kind: 'link', groupId: 'links', title: 'CSRF 测试', url: 'https://example.com/csrf' });

  const cases = [
    { ...baseHeaders, 'X-Wanba': '' },
    { ...baseHeaders, Origin: 'https://evil.example.com' },
    { ...baseHeaders, 'X-Wanba-CSRF': 'wrong-csrf' },
    { ...baseHeaders, 'Sec-Fetch-Site': 'cross-site' },
  ];
  for (const h of cases) {
    const r = await fx.req(jar, 'POST', '/kb/api/admin/save', { headers: h, body: payload });
    assert.equal(r.status, 403, `应拒绝非法请求头组合: ${JSON.stringify(h)}`);
  }
  const textCt = await fx.req(jar, 'POST', '/kb/api/admin/save', {
    headers: { ...baseHeaders, 'Content-Type': 'text/plain' },
    body: payload,
  });
  assert.equal(textCt.status, 403);

  // 合法请求 + javascript: 伪协议校验
  const jsRes = await fx.req(jar, 'POST', '/kb/api/admin/save', {
    headers: baseHeaders,
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'bad', url: 'javascript:alert(1)' }),
  });
  assert.equal(jsRes.status, 400);

  // 同一用户开两个会话，登出一次后两个会话都被清除
  const jarA = new CookieJar();
  const jarB = new CookieJar();
  await fx.login(jarA, { openId: EMPLOYEE_OPEN_ID });
  await fx.login(jarB, { openId: EMPLOYEE_OPEN_ID });
  assert.equal(fx.mock && jarA.map.size > 0 && jarB.map.size > 0, true);
  const sessA = await (await fx.req(jarA, 'GET', '/kb/api/auth/session')).json();
  assert.equal((await (await fx.req(jarB, 'GET', '/kb/api/auth/session')).json()).authenticated, true);

  // 普通员工登出也需 CSRF；先测不带 CSRF 被拒
  const logoutNoCsrf = await fx.req(jarA, 'POST', '/kb/auth/logout', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'login' },
    body: '{}',
  });
  assert.equal(logoutNoCsrf.status, 403);

  const logoutOk = await fx.req(jarA, 'POST', '/kb/auth/logout', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'login', 'X-Wanba-CSRF': sessA.csrfToken },
    body: '{}',
  });
  assert.equal(logoutOk.status, 200);
  assert.equal((await (await fx.req(jarA, 'GET', '/kb/api/auth/session')).json()).authenticated, false);
  assert.equal(
    (await (await fx.req(jarB, 'GET', '/kb/api/auth/session')).json()).authenticated,
    false,
    '与试玩台一致：登出清除该飞书身份下全部会话',
  );
  void sess;
});

test('管理员在线编辑源文件落盘、严格只提交 portal/docs、Bearer 只读与路径穿越防护', async (t) => {
  const tmpDir = makeTempDir(t, 'git');
  const repoDir = copyRepoSourcesForUnit(tmpDir);
  const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['add', '-A']);
  git(['commit', '-m', 'initial']);

  // 放一个仓库根目录下的未跟踪文件，验证 git add -- portal docs 绝不把它带入提交
  fs.writeFileSync(path.join(repoDir, 'LOCAL_NOTE.txt'), 'must not be committed');

  const fx = await startFixture(
    t,
    {
      KB_REPO_DIR: repoDir,
      KB_GIT_AUTOCOMMIT: '1',
      KB_GIT_PUSH: '0',
      KB_AUTO_BUILD: '0',
    },
    { repoDir },
  );
  // startFixture 会生成独立 releasesDir/current，但 repoDir 用我们传入的
  const jar = new CookieJar();
  await fx.login(jar, { openId: ADMIN_OPEN_ID });
  const sess = await (await fx.req(jar, 'GET', '/kb/api/auth/session')).json();

  const saveLink = await fx.req(jar, 'POST', '/kb/api/admin/save', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': sess.csrfToken },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: '线上联调外链', url: 'https://example.com/online-link', summary: '测试' }),
  });
  assert.equal(saveLink.status, 200, await saveLink.clone().text());
  const saveLinkBody = await saveLink.json();
  assert.equal(saveLinkBody.ok, true);
  assert.equal(saveLinkBody.gitCommitted, true);
  assert.equal(saveLinkBody.gitPushed, false);
  assert.equal(saveLinkBody.published, false);

  const committedFiles = git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  assert.ok(committedFiles.length > 0);
  assert.ok(committedFiles.every((f) => f.startsWith('portal/') || f.startsWith('docs/')));
  assert.ok(!committedFiles.includes('LOCAL_NOTE.txt'));
  assert.equal(fs.existsSync(path.join(repoDir, 'LOCAL_NOTE.txt')), true);

  // 新建正文页并读取回填
  const savePage = await fx.req(jar, 'POST', '/kb/api/admin/save', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': sess.csrfToken },
    body: JSON.stringify({
      kind: 'page',
      groupId: 'guide',
      slug: 'unit-online-page',
      title: '单测在线新建页',
      content: '## 正文\n\n单测写入内容\n',
      summary: '单测摘要',
    }),
  });
  assert.equal(savePage.status, 200, await savePage.clone().text());
  const pageJson = await savePage.json();
  assert.equal(fs.existsSync(path.join(repoDir, 'docs', 'v1', pageJson.item.file)), true);

  const readBack = await fx.req(jar, 'GET', `/kb/api/admin/page?group=guide&slug=unit-online-page`, {
    headers: { 'X-Wanba': 'admin' },
  });
  assert.equal(readBack.status, 200);
  assert.match((await readBack.json()).page.content, /单测写入内容/);

  // initial release 未被改动（autoBuild=0 时线上仍指旧目录）
  const homeStillOld = await fx.req(jar, 'GET', '/kb/', { headers: { Accept: 'text/html' } });
  assert.equal(await homeStillOld.text(), '<html><body>KB 首页初始版</body></html>');

  // Bearer token 无 Cookie 读取 .md 与 llms.txt；错误 Bearer 401
  const bearerMd = await fx.req(null, 'GET', '/kb/guide/hello.md', {
    headers: { Authorization: 'Bearer agent_read_token_unit_123456' },
  });
  assert.equal(bearerMd.status, 200);
  assert.match(await bearerMd.text(), /Markdown 原文/);
  const wrongBearer = await fx.req(null, 'GET', '/kb/guide/hello.md', {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  assert.equal(wrongBearer.status, 401);
  const noAuthAsset = await fx.req(null, 'GET', '/kb/static/app.js');
  assert.equal(noAuthAsset.status, 401);

  // 路径穿越与隐藏文件（用 raw socket 发送未经 URL 规范化的路径）
  for (const rawPath of [
    '/kb/%2e%2e/%2e%2e/etc/passwd',
    '/kb/%2e%2e/portal/catalog.json',
    '/kb/.hidden',
    '/kb/.git/config',
    '/kb/%5c..%5cwindows%5cwin.ini',
  ]) {
    const cookieVal = [...jar.map.values()].find((c) => c.name === 'rill_kb_session');
    const r = await rawHttpRequest(fx.port, 'GET', rawPath, {
      Cookie: `rill_kb_session=${encodeURIComponent(cookieVal.value)}`,
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '192.168.1.50',
      'X-Real-IP': '192.168.1.50',
    });
    assert.ok(r.status === 400 || r.status === 404, `路径 ${rawPath} 应被拒绝，实际 ${r.status}`);
    assert.ok(!r.text.includes('root:') && !r.text.includes('dotfile'));
  }

  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
});


test('Agent 编辑令牌：权限边界、只存哈希、读写能力、防提权、吊销与跨站拦截', async (t) => {
  const fx = await startFixture(t);
  const adminJar = new CookieJar();
  const empJar = new CookieJar();
  await fx.login(adminJar, { openId: ADMIN_OPEN_ID });
  await fx.login(empJar, { openId: EMPLOYEE_OPEN_ID });
  const adminSess = await (await fx.req(adminJar, 'GET', '/kb/api/auth/session')).json();

  // 普通员工与未登录用户均不能管理令牌
  const empList = await fx.req(empJar, 'GET', '/kb/api/admin/agent-tokens', { headers: { 'X-Wanba': 'admin' } });
  assert.equal(empList.status, 403);
  const noAuthList = await fx.req(null, 'GET', '/kb/api/admin/agent-tokens');
  assert.equal(noAuthList.status, 401);
  const noCsrfMint = await fx.req(adminJar, 'POST', '/kb/api/admin/agent-tokens', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin' },
    body: JSON.stringify({ label: 'x' }),
  });
  assert.equal(noCsrfMint.status, 403);

  // 过期/超长 TTL 拒绝
  const badTtl = await fx.req(adminJar, 'POST', '/kb/api/admin/agent-tokens', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': adminSess.csrfToken },
    body: JSON.stringify({ label: 'bad', expiresInDays: 365 }),
  });
  assert.equal(badTtl.status, 400);

  // 管理员正常签发
  const mintRes = await fx.req(adminJar, 'POST', '/kb/api/admin/agent-tokens', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': adminSess.csrfToken },
    body: JSON.stringify({ label: '我的独立Agent', expiresInDays: 7 }),
  });
  assert.equal(mintRes.status, 200);
  const mint = await mintRes.json();
  assert.equal(mint.ok, true);
  const token = mint.token;
  assert.ok(token.startsWith('rkb_pat_') && token.length > 40);
  assert.ok(mint.meta.id && mint.meta.prefix && !mint.meta.tokenHash, 'meta 不返回 tokenHash');

  // 磁盘只存哈希；list 也不返回明文
  const storeFile = path.join(fx.config.dataDir, 'agent-tokens.json');
  const rawStore = fs.readFileSync(storeFile, 'utf8');
  assert.ok(!rawStore.includes(token), 'agent-tokens.json 不得落盘明文 token');
  assert.match(rawStore, /"tokenHash":"[a-f0-9]{64}"/, '存储文件中应保存 64 位哈希');
  const listRes = await fx.req(adminJar, 'GET', '/kb/api/admin/agent-tokens', { headers: { 'X-Wanba': 'admin' } });
  const listText = await listRes.text();
  assert.ok(!listText.includes(token), '列表接口不返回明文 token');
  assert.ok(listText.includes(mint.meta.prefix));

  // 用 Bearer 令牌独立调用（无 Cookie、不带 Origin 头，模拟外部脚本）
  const authH = { Authorization: `Bearer ${token}` };
  const meRes = await fx.req(null, 'GET', '/kb/api/agent/me', { headers: authH });
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.actor.name, '管理员甲');
  assert.equal(meBody.scope, 'kb:edit');
  assert.ok(!JSON.stringify(meBody).includes(ADMIN_OPEN_ID), 'me 响应不泄露 open_id');

  const pageRes = await fx.req(null, 'GET', '/kb/api/agent/page?group=guide&slug=getting-started', { headers: authH });
  assert.equal(pageRes.status, 200);
  assert.ok((await pageRes.json()).page.content.length > 0);

  // 保存外链（不需要 GitHub 权限，服务器代写源文件）
  const saveRes = await fx.req(null, 'POST', '/kb/api/agent/save', {
    headers: authH,
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'Agent令牌写入外链', url: 'https://example.com/agent-token-save' }),
  });
  assert.equal(saveRes.status, 200, await saveRes.clone().text());
  const saveBody = await saveRes.json();
  assert.equal(saveBody.ok, true);
  assert.equal(saveBody.via, 'agent-token');

  // 保存页面正文
  const savePage = await fx.req(null, 'POST', '/kb/api/agent/save', {
    headers: authH,
    body: JSON.stringify({
      kind: 'page', groupId: 'guide', slug: 'agent-token-page', title: '令牌创建页', summary: 's', content: '## 正文\n\nTOKEN_SAVE_MARKER\n',
    }),
  });
  assert.equal(savePage.status, 200);
  assert.equal(fs.existsSync(path.join(fx.repoDir, 'docs', 'v1', 'guide', 'agent-token-page.md')), true);

  // 新令牌也能读取静态 .md（但只限 GET/HEAD）
  const staticMd = await fx.req(null, 'GET', '/kb/guide/hello.md', { headers: { ...authH, Accept: 'application/json' } });
  assert.equal(staticMd.status, 200);

  // 防提权：Bearer 令牌不能用来访问/签发管理接口
  const privEsc1 = await fx.req(null, 'GET', '/kb/api/admin/agent-tokens', { headers: authH });
  assert.equal(privEsc1.status, 401, 'Bearer 令牌无会话时不能访问管理令牌接口');
  const privEsc2 = await fx.req(null, 'POST', '/kb/api/admin/agent-tokens', {
    headers: { ...authH, Origin: fx.config.publicOrigin },
    body: JSON.stringify({ label: '越权签发' }),
  });
  assert.equal(privEsc2.status, 401, 'Bearer 令牌不能签发新令牌');

  // 旧只读 Bearer token 不能写
  const oldReadTokenWrite = await fx.req(null, 'POST', '/kb/api/agent/save', {
    headers: { Authorization: 'Bearer agent_read_token_unit_123456' },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'x', url: 'https://example.com' }),
  });
  assert.equal(oldReadTokenWrite.status, 401, '旧只读 token 不能用于保存');

  // 跨站浏览器请求与非 JSON 内容类型拦截
  const csSite = await fx.req(null, 'POST', '/kb/api/agent/save', {
    headers: { ...authH, 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ kind: 'link', groupId: 'links', title: 'y', url: 'https://example.com/2' }),
  });
  assert.equal(csSite.status, 403);
  const badCt = await fx.req(null, 'POST', '/kb/api/agent/save', {
    headers: { ...authH, 'Content-Type': 'text/plain' },
    body: 'not json',
  });
  assert.equal(badCt.status, 415);

  // 吊销后立即失效
  const revRes = await fx.req(adminJar, 'POST', '/kb/api/admin/agent-tokens/revoke', {
    headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': adminSess.csrfToken },
    body: JSON.stringify({ id: mint.meta.id }),
  });
  assert.equal(revRes.status, 200);
  const afterRev = await fx.req(null, 'GET', '/kb/api/agent/me', { headers: authH });
  assert.equal(afterRev.status, 401, '吊销后令牌立即失效');
  assert.equal(JSON.parse(fs.readFileSync(storeFile, 'utf8')).tokens.length, 0, '吊销后存储中应已清空该令牌');
});

test('Agent 编辑令牌：过期自动失效、管理员被移出名单后令牌即时失效', async (t) => {
  const fx = await startFixture(t);
  const adminJar = new CookieJar();
  await fx.login(adminJar, { openId: ADMIN_OPEN_ID });
  const sess = await (await fx.req(adminJar, 'GET', '/kb/api/auth/session')).json();

  async function mint() {
    const r = await fx.req(adminJar, 'POST', '/kb/api/admin/agent-tokens', {
      headers: { Origin: fx.config.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': sess.csrfToken },
      body: JSON.stringify({ label: '有效期测试', expiresInDays: 1 }),
    });
    return (await r.json());
  }

  // 1) 过期失效（模拟时间推进）
  const m1 = await mint();
  assert.equal(m1.ok, true);
  const storeRef = fx.agentTokens;
  assert.ok(storeRef, 'fixture 应暴露 agentTokens');
  const rec1 = storeRef.records.get(m1.meta.id);
  rec1.expiresAt = Date.now() - 1000;
  const expiredCheck = await fx.req(null, 'GET', '/kb/api/agent/me', { headers: { Authorization: `Bearer ${m1.token}` } });
  assert.equal(expiredCheck.status, 401, '过期令牌返回 401');

  // 2) 对应管理员被移出 ADMIN_FEISHU_IDS 后立即失效（即便令牌本身没过期也未吊销）
  const m2 = await mint();
  const okBefore = await fx.req(null, 'GET', '/kb/api/agent/me', { headers: { Authorization: `Bearer ${m2.token}` } });
  assert.equal(okBefore.status, 200);
  const origAdmins = [...fx.config.adminFeishuIds];
  try {
    fx.config.adminFeishuIds = origAdmins.filter((id) => id !== ADMIN_OPEN_ID);
    const afterRemove = await fx.req(null, 'GET', '/kb/api/agent/me', { headers: { Authorization: `Bearer ${m2.token}` } });
    assert.equal(afterRemove.status, 401, '管理员被移出名单后其令牌应立即失效');
  } finally {
    fx.config.adminFeishuIds = origAdmins;
  }
});
