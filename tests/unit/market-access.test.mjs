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

const DEPTS = {
  od_p: { name: '集团总部', parent_department_id: '0' },
  od_rd: { name: '游戏研发部', parent_department_id: 'od_p' },
  od_ug: { name: '用户增长团队', parent_department_id: 'od_rd' },
  od_ug_sub: { name: '投放一组', parent_department_id: 'od_ug' },
  od_mkt: { name: '市场部', parent_department_id: 'od_p' },
  od_ug_fake: { name: '用户增长团队', parent_department_id: 'od_mkt' },
  od_gameops: { name: '游戏运营部', parent_department_id: 'od_rd' },
};

function makeMockContactFetch({ usersDept, dropUserField = false, dropDeptField = false, failCode = null, calls }) {
  return async (input, init = {}) => {
    const u = new URL(String(input?.url || input));
    const p = u.pathname;
    if (p.endsWith('/tenant_access_token/internal')) {
      calls.token += 1;
      if (failCode) return new Response(JSON.stringify({ code: failCode, msg: 'no scope' }), { status: 200 });
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat_mock_token', expire: 7200 }), { status: 200 });
    }
    if (p.includes('/contact/v3/users/')) {
      calls.user += 1;
      const oid = decodeURIComponent(p.split('/').pop());
      const deptIds = usersDept[oid];
      if (!deptIds) return new Response(JSON.stringify({ code: 40004, msg: 'no dept authority' }), { status: 400 });
      const user = { open_id: oid, name: '测试成员' };
      if (!dropUserField) user.department_ids = deptIds;
      return new Response(JSON.stringify({ code: 0, data: { user } }), { status: 200 });
    }
    if (p.includes('/contact/v3/departments/')) {
      calls.dept += 1;
      const did = decodeURIComponent(p.split('/').pop());
      const d = DEPTS[did];
      if (!d) return new Response(JSON.stringify({ code: 40015, msg: 'not exist' }), { status: 400 });
      const obj = { ...d };
      if (dropDeptField) delete obj.name;
      return new Response(JSON.stringify({ code: 0, data: { department: obj } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 404 }), { status: 200 });
  };
}

test('飞书部门链校验：直接成员/子部门继承/多部门任一命中放行，同名异父或兄弟部门拒绝，缺字段一律拒绝', async () => {
  const usersDept = {
    ou_direct: ['od_ug'],
    ou_sub: ['od_ug_sub'],
    ou_multi: ['od_gameops', 'od_ug_sub'],
    ou_sibling: ['od_gameops'],
    ou_wrongparent: ['od_ug_fake'],
    ou_nodept: [],
    ou_hidden_field: ['od_ug'],
  };
  const calls = { token: 0, user: 0, dept: 0 };
  const svc = createMarketAccessService({
    config: { authMode: 'feishu', feishuApiBase: 'https://open.feishu.cn', feishuAppId: 'cli_t', feishuAppSecret: 's', marketDepartmentSegments: ['游戏研发部', '用户增长团队'], marketAccessCacheMs: 300_000 },
    fetchImpl: makeMockContactFetch({ usersDept, calls }),
    now: () => 1_700_000_000_000,
  });

  assert.equal((await svc.check('')).allowed, false);
  assert.equal((await svc.check('ou_direct')).allowed, true);
  assert.equal((await svc.check('ou_sub')).allowed, true, '子部门「投放一组」继承「用户增长团队」准入');
  assert.equal((await svc.check('ou_multi')).allowed, true);
  assert.equal((await svc.check('ou_sibling')).allowed, false);
  assert.equal((await svc.check('ou_wrongparent')).allowed, false, '同样叫「用户增长团队」但在「市场部」下不算');
  assert.equal((await svc.check('ou_nodept')).allowed, false);
  assert.equal((await svc.check('ou_hidden_field')).allowed, true);

  const userCallsBefore = calls.user;
  await Promise.all([svc.check('ou_direct'), svc.check('ou_direct'), svc.check('ou_direct')]);
  assert.equal(calls.user, userCallsBefore, '命中缓存后重复查询不再请求飞书接口');

  // 并发冷缓存去重：新实例并发 5 次同一用户只发 1 次 user 请求
  const calls2 = { token: 0, user: 0, dept: 0 };
  const svc2 = createMarketAccessService({
    config: { authMode: 'feishu', feishuApiBase: 'https://open.feishu.cn', feishuAppId: 'cli_t', feishuAppSecret: 's' },
    fetchImpl: makeMockContactFetch({ usersDept, calls: calls2 }),
  });
  const results = await Promise.all(Array.from({ length: 5 }, () => svc2.check('ou_sub')));
  assert.ok(results.every((r) => r.allowed));
  assert.equal(calls2.user, 1, '并发请求合并为一次飞书用户查询');
  assert.equal(calls2.token, 1);

  // 最小数据范围验证：匹配到「游戏研发部」后即停止上溯，不再请求更高祖先「集团总部」
  const requestedDeptIds = [];
  const minScopeFetch = async (input, init) => {
    const u = new URL(String(input?.url || input));
    if (u.pathname.includes('/contact/v3/departments/')) {
      const did = decodeURIComponent(u.pathname.split('/').pop());
      requestedDeptIds.push(did);
      if (did === 'od_p') throw new Error('would exceed minimal scope');
    }
    return makeMockContactFetch({ usersDept, calls: { token: 0, user: 0, dept: 0 } })(input, init);
  };
  const svcMin = createMarketAccessService({
    config: { authMode: 'feishu', feishuApiBase: 'https://open.feishu.cn', feishuAppId: 'cli_t', feishuAppSecret: 's' },
    fetchImpl: minScopeFetch,
  });
  assert.equal((await svcMin.check('ou_direct')).allowed, true);
  assert.deepEqual(requestedDeptIds, ['od_ug', 'od_rd'], '直接成员只查用户增长团队与其父级游戏研发部，不查更高祖先');

  // 缺少 department_ids 字段（当前线上应用缺权限时的真实表现）必须 fail-closed
  const calls3 = { token: 0, user: 0, dept: 0 };
  const svcMissingUserField = createMarketAccessService({
    config: { authMode: 'feishu', feishuApiBase: 'https://open.feishu.cn', feishuAppId: 'cli_t', feishuAppSecret: 's' },
    fetchImpl: makeMockContactFetch({ usersDept, dropUserField: true, calls: calls3 }),
  });
  const rMissingUser = await svcMissingUserField.check('ou_direct');
  assert.equal(rMissingUser.allowed, false);
  assert.equal(rMissingUser.code, 'org_lookup_unavailable');

  const svcMissingDeptField = createMarketAccessService({
    config: { authMode: 'feishu', feishuApiBase: 'https://open.feishu.cn', feishuAppId: 'cli_t', feishuAppSecret: 's' },
    fetchImpl: makeMockContactFetch({ usersDept, dropDeptField: true, calls: { token: 0, user: 0, dept: 0 } }),
  });
  const rMissingDept = await svcMissingDeptField.check('ou_direct');
  assert.equal(rMissingDept.allowed, false);
  assert.equal(rMissingDept.code, 'org_lookup_unavailable');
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
  return (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((c) => {
    const [pair] = c.split(';');
    return pair;
  });
}

const ADMIN_ID = 'ou_mkt_admin_outside';
const GROWTH_EMP_ID = 'ou_mkt_growth_emp';
const OUT_EMP_ID = 'ou_mkt_outside_emp';

test('线上服务市场板块权限：网页/.md/JSON/Bearer/搜索与后台接口全链路部门隔离', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-mkt-perm-test-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'portal'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'portal', 'catalog.json'), path.join(repoDir, 'portal', 'catalog.json'));
  fs.cpSync(path.join(projectRoot, 'docs', 'v1'), path.join(repoDir, 'docs', 'v1'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}api`) && !src.includes('/api'),
  });
  writeCatalogAndDerived(loadCatalog(repoDir), repoDir);

  // 构造双视图 release：market/ 为完整版，public/ 为无市场公开版
  const relDir = path.join(tmp, 'releases', 'dual');
  const mkDir = (rel, body, sub) => {
    const abs = path.join(relDir, sub, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  };
  mkDir('index.html', '<html>PUBLIC_HOME_VIEW</html>', 'public');
  mkDir('market/index.html', '<html>MARKET_MUST_NOT_LEAK</html>', 'public');
  fs.rmSync(path.join(relDir, 'public', 'market'), { recursive: true, force: true });
  mkDir('guide/skills.md', 'public-guide-md', 'public');
  mkDir('llms-full.txt', 'public-llms-content', 'public');
  mkDir('index.html', '<html>FULL_HOME_VIEW 含市场入口</html>', 'market');
  mkDir('market/market-home.html', '<html>SECRET_MARKET_HTML 世界书内容正文</html>', 'market');
  mkDir('market/market-home.md', 'SECRET_MARKET_MD 归因血缘未闭合', 'market');
  mkDir('market/data-interfaces.json', '{"interfaces":[{"name":"secret-api"}]}', 'market');
  mkDir('guide/skills.md', 'full-guide-md', 'market');
  mkDir('llms-full.txt', 'full-llms-content 含市场正文', 'market');
  fs.symlinkSync(relDir, path.join(tmp, 'current'), process.platform === 'win32' ? 'junction' : 'dir');

  const releasesDir = path.join(tmp, 'releases');
  fs.mkdirSync(releasesDir, { recursive: true });

  const cfg = loadKbConfig({
    HOST: '127.0.0.1', PORT: '0', KB_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    KB_BASE_PATH: '/kb', KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu', FEISHU_APP_ID: 'cli_mkt_test', FEISHU_APP_SECRET: 'app_secret_mkt_0123456789',
    FEISHU_TENANT_KEY: 'tenant_mkt_1', AUTH_SESSION_SECRET: 'session-secret-mkt-64chars-0123456789abcdef',
    ADMIN_FEISHU_IDS: ADMIN_ID, KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    TRUSTED_PROXIES: '127.0.0.1', REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8', PC_IPS: '192.168.0.0/16',
    KB_AGENT_API_TOKEN: 'legacy_read_token_mkt_12345',
    KB_REPO_DIR: repoDir, KB_RELEASES_DIR: releasesDir, KB_CURRENT_LINK: path.join(tmp, 'current'),
    KB_DATA_DIR: path.join(tmp, 'data'),
    KB_AUTO_BUILD: '0', KB_GIT_AUTOCOMMIT: '0', KB_GIT_PUSH: '0',
  });

  const userDepts = {
    [ADMIN_ID]: ['od_gameops'],       // 管理员但不在用户增长团队
    [GROWTH_EMP_ID]: ['od_ug_sub'],   // 非管理员普通员工，在子部门「投放一组」
    [OUT_EMP_ID]: ['od_ug_fake'],     // 普通员工，在「市场部」下同名的「用户增长团队」
  };
  const mockUsers = {
    [ADMIN_ID]: { open_id: ADMIN_ID, name: '部门外管理员', tenant_key: 'tenant_mkt_1' },
    [GROWTH_EMP_ID]: { open_id: GROWTH_EMP_ID, name: '增长组员工', tenant_key: 'tenant_mkt_1' },
    [OUT_EMP_ID]: { open_id: OUT_EMP_ID, name: '部门外员工', tenant_key: 'tenant_mkt_1' },
  };
  const codes = new Map();
  const tokens = new Map();
  const contactFetch = makeMockContactFetch({ usersDept: userDepts, calls: { token: 0, user: 0, dept: 0 } });
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(String(input?.url || input));
    if (u.pathname.endsWith('/tenant_access_token/internal') || u.pathname.includes('/contact/v3/')) {
      return contactFetch(input, init);
    }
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

  const { server } = createKbServer({ config: cfg, fetchImpl });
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
    const code = 'cm_' + Math.random().toString(36).slice(2, 10);
    codes.set(code, { user: mockUsers[openId] });
    const ck1 = cookiesFrom(r1).map((c) => `${c.split('=')[0]}=${c.split('=')[1]}`).join('; ');
    const r2 = await raw('GET', `/auth/callback?code=${code}&state=${encodeURIComponent(st)}`, { Cookie: ck1 });
    const sessCookies = cookiesFrom(r2).filter((c) => c.startsWith('rill_kb_session=')).join('; ');
    const s = await (await raw('GET', '/kb/api/auth/session', { Cookie: sessCookies })).json();
    return { cookie: sessCookies, csrf: s.csrfToken, session: s };
  }

  // 1. 未登录与通用 token 拦截
  const anonPage = await raw('GET', '/kb/market/market-home', { Accept: 'text/html' });
  assert.equal(anonPage.status, 302, '未登录访问市场页面跳转飞书登录');
  const legacyTokenRead = await raw('GET', '/kb/market/market-home.md', { Authorization: 'Bearer legacy_read_token_mkt_12345' });
  assert.equal(legacyTokenRead.status, 401, '旧只读 KB_AGENT_API_TOKEN 不能读取受限市场 Markdown');
  const anonJson = await raw('GET', '/kb/market/data-interfaces.json', { Accept: 'application/json' });
  assert.equal(anonJson.status, 401, '未登录拉取市场 JSON 返回 401');

  // 2. 部门外管理员：页面/MD/JSON/llms/首页/搜索视图全部隔离，后台接口 403
  const admin = await login(ADMIN_ID);
  assert.equal(admin.session.marketAccess.allowed, false, '部门外管理员 marketAccess=false');
  const adminMarketHtml = await raw('GET', '/kb/market/market-home', { Cookie: admin.cookie, Accept: 'text/html' });
  assert.equal(adminMarketHtml.status, 403);
  const adminHtmlText = await adminMarketHtml.text();
  assert.ok(!adminHtmlText.includes('SECRET_MARKET_HTML') && adminHtmlText.includes('游戏研发部-用户增长团队'));
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Cookie: admin.cookie })).status, 403);
  assert.equal((await raw('GET', '/kb/market/data-interfaces.json', { Cookie: admin.cookie })).status, 403);

  const adminHome = await (await raw('GET', '/kb/', { Cookie: admin.cookie })).text();
  assert.ok(adminHome.includes('PUBLIC_HOME_VIEW') && !adminHome.includes('FULL_HOME_VIEW'), '非授权用户拿到 public 视图首页');
  const adminGuideMd = await (await raw('GET', '/kb/guide/skills.md', { Cookie: admin.cookie })).text();
  assert.equal(adminGuideMd, 'public-guide-md', '非授权用户普通页面也走 public 视图避免侧边栏出现市场组');
  const adminLlms = await (await raw('GET', '/kb/llms-full.txt', { Cookie: admin.cookie })).text();
  assert.equal(adminLlms, 'public-llms-content');

  const adminPortal = await (await raw('GET', '/kb/api/admin/portal', { Cookie: admin.cookie, 'X-Wanba': 'admin' })).json();
  assert.ok(adminPortal.catalog.groups.every((g) => g.id !== 'market' && !String(g.dir || '').startsWith('market')), '/api/admin/portal 对非成员过滤市场分组');
  const adminReadPage = await raw('GET', '/kb/api/admin/page?group=market-cognition&slug=market-cognition-home', {
    Cookie: admin.cookie, 'X-Wanba': 'admin',
  });
  assert.equal(adminReadPage.status, 403);

  const adminSaveMarket = await raw('POST', '/kb/api/admin/save', {
    Cookie: admin.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'page', groupId: 'market-cognition', slug: 'hack-mkt', title: '越权页', content: '正文' }));
  assert.equal(adminSaveMarket.status, 403, '部门外管理员保存市场新页 403');

  const adminMoveOut = await raw('POST', '/kb/api/admin/save', {
    Cookie: admin.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'page', groupId: 'guide', slug: 'market-cognition-home', title: '搬走', content: '搬走正文' }));
  assert.equal(adminMoveOut.status, 403, '把已有市场页 slug 移到非市场组同样被 403 拦截');

  const adminImportDry = await raw('POST', '/kb/api/admin/import', {
    Cookie: admin.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ groupId: 'market', dryRun: true }));
  assert.equal(adminImportDry.status, 403, '连 dryRun import 到市场组也拒绝部门外用户');

  // 管理员签发 Agent 令牌后，令牌归属管理员不在部门内也不能读/写市场页，也不能直读市场静态文件
  const mintR = await raw('POST', '/kb/api/admin/agent-tokens', {
    Cookie: admin.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ label: '部门外Agent', expiresInDays: 7 }));
  const { token: agentToken } = await mintR.json();
  const agentReadMarket = await raw('GET', '/kb/api/agent/page?group=market-cognition&slug=market-cognition-home', {
    Authorization: `Bearer ${agentToken}`,
  });
  assert.equal(agentReadMarket.status, 403, 'Agent 令牌归属人不在市场部门时不能读市场源文件');
  assert.equal((await raw('GET', '/kb/market/market-home.md', { Authorization: `Bearer ${agentToken}` })).status, 401);
  const agentSaveMarket = await raw('POST', '/kb/api/agent/save', {
    Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'page', groupId: 'market-data', slug: 'agent-hack', title: '越权', content: '正文' }));
  assert.equal(agentSaveMarket.status, 403);

  // 3. 部门内普通员工（非管理员，子部门继承）：可读市场全部网页/MD/JSON/llms，但仍不能进管理接口
  const emp = await login(GROWTH_EMP_ID);
  assert.equal(emp.session.marketAccess.allowed, true, '子部门员工 marketAccess=true');
  assert.equal(emp.session.isAdmin, false);
  const empMarketHtml = await raw('GET', '/kb/market/market-home', { Cookie: emp.cookie, Accept: 'text/html' });
  assert.equal(empMarketHtml.status, 200);
  assert.ok((await empMarketHtml.text()).includes('SECRET_MARKET_HTML'));
  const empMd = await raw('GET', '/kb/market/market-home.md', { Cookie: emp.cookie });
  assert.equal(empMd.status, 200);
  assert.ok((await empMd.text()).includes('SECRET_MARKET_MD'));
  assert.equal((await raw('GET', '/kb/market/data-interfaces.json', { Cookie: emp.cookie })).status, 200);
  assert.equal(await (await raw('GET', '/kb/llms-full.txt', { Cookie: emp.cookie })).text(), 'full-llms-content 含市场正文');
  assert.ok((await (await raw('GET', '/kb/', { Cookie: emp.cookie })).text()).includes('FULL_HOME_VIEW'));
  assert.equal((await raw('GET', '/kb/api/admin/portal', { Cookie: emp.cookie, 'X-Wanba': 'admin' })).status, 403, '普通成员可读市场网页但非管理员不能调管理接口');

  // 4. 同名部门不同父部门的员工拒绝
  const outEmp = await login(OUT_EMP_ID);
  assert.equal(outEmp.session.marketAccess.allowed, false);
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: outEmp.cookie })).status, 403);
});
