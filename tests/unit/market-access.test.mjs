import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKbConfig } from '../../server/auth.mjs';
import { createKbServer } from '../../server/kb-server.mjs';
import { createMarketAccessService } from '../../server/market-access.mjs';
import { loadCatalog, writeCatalogAndDerived } from '../../scripts/portal-store.ts';
import { isMarketGroup, isMarketUrlPath, filterCatalogForMarketVisibility } from '../../theme/portal-shared.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 与线上策略一一对应的测试 open_id：陈炯璇(编辑+访问)、董克敌(编辑+访问)、孙志超(仅访问的管理员)、张肖依/马松枝(仅访问的非管理员)
const CHEN_ID = 'ou_test_mkt_chen_jx';
const DONG_ID = 'ou_test_mkt_dong_kd';
const SUN_ID = 'ou_test_mkt_sun_zc';
const ZHANG_ID = 'ou_test_mkt_zhang_xy';
const MA_ID = 'ou_test_mkt_ma_sz';
const OUT_ADMIN_ID = 'ou_test_mkt_out_admin';

test('白名单准入服务：编辑名单自动含访问权，仅访问名单只读，名单外一律拒绝，authMode=none 本机放行', async () => {
  const svc = createMarketAccessService({
    config: {
      authMode: 'feishu',
      marketEditOpenIds: [CHEN_ID, DONG_ID],
      marketAccessOpenIds: [SUN_ID, ZHANG_ID, MA_ID],
    },
  });
  for (const id of [CHEN_ID, DONG_ID]) {
    const r = await svc.check(id);
    assert.equal(r.allowed, true);
    assert.equal(r.canEdit, true);
  }
  for (const id of [SUN_ID, ZHANG_ID, MA_ID]) {
    const r = await svc.check(id);
    assert.equal(r.allowed, true, `${id} 仅访问名单应可读`);
    assert.equal(r.canEdit, false, `${id} 仅访问名单不可写`);
  }
  assert.equal((await svc.check(OUT_ADMIN_ID)).allowed, false);
  assert.equal((await svc.check('')).code, 'unauthenticated');
  const rNone = await createMarketAccessService({ config: { authMode: 'none' } }).check('');
  assert.equal(rNone.allowed && rNone.canEdit, true);
});

test('URL 与 catalog 市场识别纯函数正确区分边界', () => {
  assert.equal(isMarketUrlPath('/market'), true);
  assert.equal(isMarketUrlPath('/kb/market/', '/kb'), true);
  assert.equal(isMarketUrlPath('/kb/market/data/market-data-home.html', '/kb'), true);
  assert.equal(isMarketUrlPath('/kb/market/data-interfaces.json', '/kb'), true);
  assert.equal(isMarketUrlPath('/marketing/foo'), false);
  assert.equal(isMarketUrlPath('/guide/performance'), false);
  assert.equal(isMarketGroup({ id: 'market-cognition', dir: 'market/cognition' }), true);
  assert.equal(isMarketGroup({ id: 'guide', dir: 'guide' }), false);
  const cat = { site: { icon: '', title: '', subtitle: '', summary: '' }, groups: [
    { id: 'market', title: '市场分析', icon: '📈', dir: 'market', showOnHome: true, items: [] },
    { id: 'guide', title: '指南', icon: '📁', dir: 'guide', showOnHome: true, items: [] },
  ] };
  assert.equal(filterCatalogForMarketVisibility(cat, false).groups.length, 1);
  assert.equal(filterCatalogForMarketVisibility(cat, true).groups.length, 2);
});

function cookiesFrom(res) {
  return (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((c) => c.split(';')[0]);
}

test('线上服务市场白名单权限矩阵：陈炯璇/董克敌可编辑+访问，孙志超/张肖依/马松枝仅阅读，名单外管理员不可访问', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-mkt-5p-test-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'portal'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'portal', 'catalog.json'), path.join(repoDir, 'portal', 'catalog.json'));
  fs.cpSync(path.join(projectRoot, 'docs', 'v1'), path.join(repoDir, 'docs', 'v1'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}api`) && !src.includes('/api'),
  });
  writeCatalogAndDerived(loadCatalog(repoDir), repoDir);

  const relDir = path.join(tmp, 'releases', 'dual');
  const mkDir = (rel, body, sub) => {
    const abs = path.join(relDir, sub, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  };
  mkDir('index.html', '<html>PUBLIC_HOME_VIEW</html>', 'public');
  mkDir('guide/skills.md', 'public-guide-md', 'public');
  mkDir('llms-full.txt', 'public-llms-content', 'public');
  mkDir('index.html', '<html>FULL_HOME_VIEW 含市场入口</html>', 'market');
  mkDir('market/market-home.html', '<html>SECRET_MARKET_HTML 市场正文</html>', 'market');
  mkDir('market/market-home.md', 'SECRET_MARKET_MD 归因血缘未闭合', 'market');
  mkDir('market/data-interfaces.json', '{"interfaces":[{"name":"secret-api"}]}', 'market');
  mkDir('guide/skills.md', 'full-guide-md', 'market');
  mkDir('llms-full.txt', 'full-llms-content 含市场正文', 'market');
  const currentLink = path.join(tmp, 'current');
  fs.symlinkSync(relDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir');

  const releasesDir = path.join(tmp, 'releases');
  const baseCfgEnv = {
    HOST: '127.0.0.1', PORT: '0', KB_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    KB_BASE_PATH: '/kb', KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu', FEISHU_APP_ID: 'cli_mkt_allow', FEISHU_APP_SECRET: 'app_secret_mkt_allow_0123456789',
    FEISHU_TENANT_KEY: 'tenant_mkt_1', AUTH_SESSION_SECRET: 'session-secret-mkt-allow-64chars-0123456789abcdef',
    ADMIN_FEISHU_IDS: `${CHEN_ID},${DONG_ID},${SUN_ID},${OUT_ADMIN_ID}`, KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    TRUSTED_PROXIES: '127.0.0.1', REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8', PC_IPS: '192.168.0.0/16',
    KB_AGENT_API_TOKEN: 'legacy_read_token_allow_12345',
    KB_MARKET_EDIT_OPEN_IDS: `${CHEN_ID},${DONG_ID}`,
    KB_MARKET_ACCESS_OPEN_IDS: `${SUN_ID},${ZHANG_ID},${MA_ID}`,
    KB_REPO_DIR: repoDir, KB_RELEASES_DIR: releasesDir, KB_CURRENT_LINK: currentLink,
    KB_DATA_DIR: path.join(tmp, 'data'),
    KB_AUTO_BUILD: '0', KB_GIT_AUTOCOMMIT: '0', KB_GIT_PUSH: '0',
  };
  assert.throws(() => loadKbConfig({ ...baseCfgEnv, KB_MARKET_EDIT_OPEN_IDS: 'bad-format-id' }), /配置无效/);
  assert.throws(() => loadKbConfig({ ...baseCfgEnv, KB_MARKET_ACCESS_OPEN_IDS: `${SUN_ID},12345` }), /配置无效/);

  const cfg = loadKbConfig(baseCfgEnv);
  const mockUsers = {
    [CHEN_ID]: { open_id: CHEN_ID, name: '陈炯璇', tenant_key: 'tenant_mkt_1' },
    [DONG_ID]: { open_id: DONG_ID, name: '董克敌', tenant_key: 'tenant_mkt_1' },
    [SUN_ID]: { open_id: SUN_ID, name: '孙志超', tenant_key: 'tenant_mkt_1' },
    [ZHANG_ID]: { open_id: ZHANG_ID, name: '张肖依', tenant_key: 'tenant_mkt_1' },
    [MA_ID]: { open_id: MA_ID, name: '马松枝', tenant_key: 'tenant_mkt_1' },
    [OUT_ADMIN_ID]: { open_id: OUT_ADMIN_ID, name: '名单外管理员', tenant_key: 'tenant_mkt_1' },
  };
  const codes = new Map();
  const tokens = new Map();
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(String(input?.url || input));
    if (u.pathname.endsWith('/token')) {
      const b = JSON.parse(String(init.body || '{}'));
      const rec = codes.get(b.code);
      if (!rec) return new Response(JSON.stringify({ code: 20003 }), { status: 200 });
      codes.delete(b.code);
      const at = 'at_' + b.code;
      tokens.set(at, rec.user);
      return new Response(JSON.stringify({ code: 0, access_token: at }), { status: 200 });
    }
    if (u.pathname.endsWith('/user_info')) {
      const at = String(init.headers?.Authorization || '').replace(/^Bearer /, '');
      const user = tokens.get(at);
      return new Response(JSON.stringify({ code: user ? 0 : 401, data: user || undefined }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 404 }), { status: 200 });
  };

  const { server, marketAccess } = createKbServer({ config: cfg, fetchImpl });
  assert.equal(marketAccess.canEdit(CHEN_ID), true);
  assert.equal(marketAccess.canEdit(DONG_ID), true);
  assert.equal(marketAccess.canEdit(SUN_ID), false);
  assert.equal(marketAccess.canView(MA_ID), true);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cfg.publicOrigin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));

  async function raw(method, p, headers = {}, body) {
    return fetch(`http://127.0.0.1:${server.address().port}${p}`, {
      method,
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.168.1.66', 'X-Real-IP': '192.168.1.66', ...headers },
      body,
      redirect: 'manual',
    });
  }

  async function login(openId) {
    const r1 = await raw('GET', '/kb/auth/login');
    const loc = new URL(r1.headers.get('location'));
    const st = loc.searchParams.get('state');
    const code = 'cl_' + Math.random().toString(36).slice(2, 10);
    codes.set(code, { user: mockUsers[openId] });
    const ck1 = cookiesFrom(r1).join('; ');
    const r2 = await raw('GET', `/auth/callback?code=${code}&state=${encodeURIComponent(st)}`, { Cookie: ck1 });
    const sessCookies = cookiesFrom(r2).filter((c) => c.startsWith('rill_kb_session=')).join('; ');
    const s = await (await raw('GET', '/kb/api/auth/session', { Cookie: sessCookies })).json();
    return { cookie: sessCookies, csrf: s.csrfToken, session: s };
  }

  const saveHeaders = (u) => ({
    Cookie: u.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': u.csrf, 'Content-Type': 'application/json',
  });

  assert.equal((await raw('GET', '/kb/market/market-home', { Accept: 'text/html' })).status, 302);
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Authorization: 'Bearer legacy_read_token_allow_12345' })).status, 401);
  assert.equal((await raw('GET', '/kb/guide/skills.md', { Authorization: 'Bearer legacy_read_token_allow_12345' })).status, 200);

  // 陈炯璇：编辑+访问、保存、导入预检、Agent 令牌写市场
  const chen = await login(CHEN_ID);
  assert.equal(chen.session.marketAccess.allowed && chen.session.marketAccess.canEdit, true);
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: chen.cookie })).status, 200);
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Cookie: chen.cookie })).status, 200);
  assert.ok((await (await raw('GET', '/kb/', { Cookie: chen.cookie })).text()).includes('FULL_HOME_VIEW'));
  const chenPortal = await (await raw('GET', '/kb/api/admin/portal', { Cookie: chen.cookie, 'X-Wanba': 'admin' })).json();
  assert.ok(chenPortal.catalog.groups.some((g) => g.id === 'market'));
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(chen), JSON.stringify({
    kind: 'page', groupId: 'market-cognition', slug: 'chen-edit-ok', title: '陈炯璇建的市场页', content: '## 正文\n\n允许编辑。\n',
  }))).status, 200);
  fs.writeFileSync(path.join(repoDir, 'docs/v1/market/history/market-hist-imp.md'), '---\ntitle: 导入历史页\n---\n\n正文。\n');
  assert.equal((await raw('POST', '/kb/api/admin/import', saveHeaders(chen), JSON.stringify({ groupId: 'market-history', dryRun: true }))).status, 200);
  const mintChen = await raw('POST', '/kb/api/admin/agent-tokens', saveHeaders(chen), JSON.stringify({ label: '陈炯璇Agent', expiresInDays: 7 }));
  const { token: chenAgentToken } = await mintChen.json();
  assert.equal((await raw('POST', '/kb/api/agent/save', {
    Authorization: `Bearer ${chenAgentToken}`, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'page', groupId: 'market-assets', slug: 'chen-agent-ok', title: '陈炯璇Agent建页', content: '正文' }))).status, 200);

  // 董克敌：同样拥有市场编辑权 + 访问权
  const dong = await login(DONG_ID);
  assert.equal(dong.session.marketAccess.allowed, true);
  assert.equal(dong.session.marketAccess.canEdit, true, '董克敌已升级为市场编辑权');
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: dong.cookie })).status, 200);
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(dong), JSON.stringify({
    kind: 'page', groupId: 'market-data', slug: 'dong-edit-ok', title: '董克敌建的市场页', content: '正文',
  }))).status, 200, '董克敌可保存市场页');

  // 孙志超：全站管理员但市场板块仅访问——能读一切市场内容，不能改市场，非市场管理员权保留
  const sun = await login(SUN_ID);
  assert.equal(sun.session.isAdmin, true);
  assert.equal(sun.session.marketAccess.allowed, true);
  assert.equal(sun.session.marketAccess.canEdit, false);
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: sun.cookie })).status, 200);
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Cookie: sun.cookie })).status, 200);
  assert.equal((await raw('GET', '/kb/market/data-interfaces.json', { Cookie: sun.cookie })).status, 200);
  assert.equal(await (await raw('GET', '/kb/llms-full.txt', { Cookie: sun.cookie })).text(), 'full-llms-content 含市场正文');
  assert.ok((await (await raw('GET', '/kb/', { Cookie: sun.cookie })).text()).includes('FULL_HOME_VIEW'));

  const catBeforeSunWrites = fs.readFileSync(path.join(repoDir, 'portal', 'catalog.json'));
  const sunSaveMarket = await raw('POST', '/kb/api/admin/save', saveHeaders(sun), JSON.stringify({
    kind: 'page', groupId: 'market-cognition', slug: 'sun-cannot-edit', title: '越权编辑', content: '正文',
  }));
  assert.equal(sunSaveMarket.status, 403);
  assert.ok(((await sunSaveMarket.json()).error || '').includes('没有编辑权限'));
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(sun), JSON.stringify({
    kind: 'page', groupId: 'market-cognition', slug: 'market-cognition-home', title: '改标题', content: '篡改正文',
  }))).status, 403, '孙志超不能改已有市场页');
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(sun), JSON.stringify({
    kind: 'page', groupId: 'guide', slug: 'market-cognition-home', title: '搬走', content: '搬走正文',
  }))).status, 403, '孙志超不能把市场 slug 搬走');
  assert.equal(fs.readFileSync(path.join(repoDir, 'portal', 'catalog.json')).equals(catBeforeSunWrites), true);
  assert.equal((await raw('POST', '/kb/api/admin/import', saveHeaders(sun), JSON.stringify({ groupId: 'market', dryRun: true }))).status, 403);
  assert.equal((await raw('GET', '/kb/api/admin/page?group=market-cognition&slug=market-cognition-home', { Cookie: sun.cookie, 'X-Wanba': 'admin' })).status, 403);
  const sunPortal = await (await raw('GET', '/kb/api/admin/portal', { Cookie: sun.cookie, 'X-Wanba': 'admin' })).json();
  assert.ok(sunPortal.catalog.groups.every((g) => g.id !== 'market' && !String(g.dir || '').startsWith('market')));
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(sun), JSON.stringify({
    kind: 'link', groupId: 'links', title: '非市场外链测试', url: 'https://example.com/sun-non-market-link',
  }))).status, 200, '不影响孙志超在其它分组的正常管理员权限');

  const mintSun = await raw('POST', '/kb/api/admin/agent-tokens', saveHeaders(sun), JSON.stringify({ label: '孙志超Agent', expiresInDays: 7 }));
  const { token: sunAgentToken } = await mintSun.json();
  assert.equal((await raw('GET', '/kb/api/agent/page?group=market-cognition&slug=market-cognition-home', { Authorization: `Bearer ${sunAgentToken}` })).status, 200);
  assert.equal((await raw('POST', '/kb/api/agent/save', {
    Authorization: `Bearer ${sunAgentToken}`, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'page', groupId: 'market-data', slug: 'sun-agent-hack', title: '越权', content: '正文' }))).status, 403);

  // 张肖依、马松枝：非管理员但有阅读权——网页/.md/JSON/完整视图可读，管理接口 403
  for (const [label, id] of [['张肖依', ZHANG_ID], ['马松枝', MA_ID]]) {
    const u = await login(id);
    assert.equal(u.session.isAdmin, false, `${label} 不是全站管理员`);
    assert.equal(u.session.marketAccess.allowed, true, `${label} 有市场阅读权`);
    assert.equal(u.session.marketAccess.canEdit, false, `${label} 无市场编辑权`);
    assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: u.cookie })).status, 200, `${label} 可读市场 HTML`);
    assert.equal((await raw('GET', '/kb/market/market-home.md', { Cookie: u.cookie })).status, 200, `${label} 可读市场 .md`);
    assert.equal((await raw('GET', '/kb/market/data-interfaces.json', { Cookie: u.cookie })).status, 200, `${label} 可读市场 JSON`);
    assert.ok((await (await raw('GET', '/kb/', { Cookie: u.cookie })).text()).includes('FULL_HOME_VIEW'), `${label} 看到含市场入口的完整主页`);
    assert.equal(await (await raw('GET', '/kb/llms-full.txt', { Cookie: u.cookie })).text(), 'full-llms-content 含市场正文');
    assert.equal((await raw('GET', '/kb/api/admin/portal', { Cookie: u.cookie, 'X-Wanba': 'admin' })).status, 403);
  }

  // 名单外管理员：市场读写全部拒绝，非市场管理员权不受影响
  const outAdmin = await login(OUT_ADMIN_ID);
  assert.equal(outAdmin.session.isAdmin, true);
  assert.equal(outAdmin.session.marketAccess.allowed, false);
  assert.equal(outAdmin.session.marketAccess.canEdit, false);
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: outAdmin.cookie })).status, 403);
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Cookie: outAdmin.cookie })).status, 403);
  assert.ok((await (await raw('GET', '/kb/', { Cookie: outAdmin.cookie })).text()).includes('PUBLIC_HOME_VIEW'));
  assert.equal(await (await raw('GET', '/kb/llms-full.txt', { Cookie: outAdmin.cookie })).text(), 'public-llms-content');
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(outAdmin), JSON.stringify({
    kind: 'page', groupId: 'market-data', slug: 'out-hack', title: '越权', content: '正文',
  }))).status, 403);
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(outAdmin), JSON.stringify({
    kind: 'link', groupId: 'links', title: '名单外管理员非市场外链', url: 'https://example.com/out-non-market',
  }))).status, 200);
});
