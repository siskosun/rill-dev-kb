import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKbConfig } from '../../server/auth.mjs';
import { createKbServer } from '../../server/kb-server.mjs';
import { loadCatalog, writeCatalogAndDerived } from '../../scripts/portal-store.ts';
import { isMarketGroup } from '../../theme/portal-shared.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 模拟真实线上 3 管理员（陈炯璇、董克敌、孙志超），市场名单为 4 编辑（+李翠贤、赵钰）+ 4 阅读（+梁名珠）
const CHEN_ID = 'ou_scope_chen_jx';
const DONG_ID = 'ou_scope_dong_kd';
const SUN_ID = 'ou_scope_sun_zc';
const LI_CX_ID = 'ou_scope_li_cuixian';
const ZHAO_Y_ID = 'ou_scope_zhao_yu';
const LIANG_MZ_ID = 'ou_scope_liang_mingzhu';
const ZHANG_ID = 'ou_scope_zhang_xy';
const MA_ID = 'ou_scope_ma_sz';

function cookiesFrom(res) {
  return (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((c) => c.split(';')[0]);
}

test('市场编辑权授予非全站管理员（李翠贤、赵钰）与新增阅读权（梁名珠）：后台通道与跨组边界', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-mkt-only-ed-test-'));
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
  mkDir('index.html', '<html>FULL_HOME_VIEW</html>', 'market');
  mkDir('market/market-home.html', '<html>SECRET_MARKET_HTML</html>', 'market');
  const currentLink = path.join(tmp, 'current');
  fs.symlinkSync(relDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir');
  const releasesDir = path.join(tmp, 'releases');

  const cfg = loadKbConfig({
    HOST: '127.0.0.1', PORT: '0', KB_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    KB_BASE_PATH: '/kb', KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu', FEISHU_APP_ID: 'cli_mkt_only_ed', FEISHU_APP_SECRET: 'app_secret_only_ed_0123456789abcd',
    FEISHU_TENANT_KEY: 'tenant_mkt_1', AUTH_SESSION_SECRET: 'session-secret-only-ed-64chars-0123456789abcdefgh',
    ADMIN_FEISHU_IDS: `${CHEN_ID},${DONG_ID},${SUN_ID}`, KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    TRUSTED_PROXIES: '127.0.0.1', REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8', PC_IPS: '192.168.0.0/16',
    KB_MARKET_EDIT_OPEN_IDS: `${CHEN_ID},${DONG_ID},${LI_CX_ID},${ZHAO_Y_ID}`,
    KB_MARKET_ACCESS_OPEN_IDS: `${SUN_ID},${ZHANG_ID},${MA_ID},${LIANG_MZ_ID}`,
    KB_REPO_DIR: repoDir, KB_RELEASES_DIR: releasesDir, KB_CURRENT_LINK: currentLink,
    KB_DATA_DIR: path.join(tmp, 'data'),
    KB_AUTO_BUILD: '0', KB_GIT_AUTOCOMMIT: '0', KB_GIT_PUSH: '0',
  });

  const mockUsers = {
    [CHEN_ID]: { open_id: CHEN_ID, name: '陈炯璇', tenant_key: 'tenant_mkt_1' },
    [DONG_ID]: { open_id: DONG_ID, name: '董克敌', tenant_key: 'tenant_mkt_1' },
    [SUN_ID]: { open_id: SUN_ID, name: '孙志超', tenant_key: 'tenant_mkt_1' },
    [LI_CX_ID]: { open_id: LI_CX_ID, name: '李翠贤', tenant_key: 'tenant_mkt_1' },
    [ZHAO_Y_ID]: { open_id: ZHAO_Y_ID, name: '赵钰', tenant_key: 'tenant_mkt_1' },
    [LIANG_MZ_ID]: { open_id: LIANG_MZ_ID, name: '梁名珠', tenant_key: 'tenant_mkt_1' },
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
    const code = 'co_' + Math.random().toString(36).slice(2, 10);
    codes.set(code, { user: mockUsers[openId] });
    const ck1 = cookiesFrom(r1).join('; ');
    const r2 = await raw('GET', `/auth/callback?code=${code}&state=${encodeURIComponent(st)}`, { Cookie: ck1 });
    const sessCookies = cookiesFrom(r2).filter((c) => c.startsWith('rill_kb_session=')).join('; ');
    const s = await (await raw('GET', '/kb/api/auth/session', { Cookie: sessCookies })).json();
    return { cookie: sessCookies, csrf: s.csrfToken, session: s };
  }

  const saveHeaders = (u, extra = {}) => ({
    Cookie: u.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': u.csrf, 'Content-Type': 'application/json', ...extra,
  });

  // 李翠贤：非全站管理员但有市场编辑权
  const li = await login(LI_CX_ID);
  assert.equal(li.session.isAdmin, false, '李翠贤不在 ADMIN_FEISHU_IDS 内');
  assert.equal(li.session.marketAccess.allowed, true);
  assert.equal(li.session.marketAccess.canEdit, true, '受管内网 PC 下李翠贤可编辑市场');
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: li.cookie })).status, 200);

  const liPortalR = await raw('GET', '/kb/api/admin/portal', { Cookie: li.cookie, 'X-Wanba': 'admin' });
  assert.equal(liPortalR.status, 200, '李翠贤可访问后台目录接口');
  const liPortal = await liPortalR.json();
  assert.ok(liPortal.catalog.groups.length >= 5 && liPortal.catalog.groups.every((g) => isMarketGroup(g)), '/api/admin/portal 只返回市场分组');
  assert.ok(!liPortal.catalog.groups.some((g) => g.id === 'guide' || g.id === 'links'));

  assert.equal((await raw('GET', '/kb/api/admin/page?group=market-cognition&slug=market-cognition-home', {
    Cookie: li.cookie, 'X-Wanba': 'admin',
  })).status, 200);
  assert.equal((await raw('GET', '/kb/api/admin/page?group=guide&slug=performance', {
    Cookie: li.cookie, 'X-Wanba': 'admin',
  })).status, 403, '不可通过编辑接口读取非市场页源文件');

  const liSaveNew = await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'page', groupId: 'market-assets', slug: 'li-cuixian-page', title: '李翠贤的市场页', content: '## 资产\n\n李翠贤编写。\n',
  }));
  assert.equal(liSaveNew.status, 200, await liSaveNew.clone().text());
  assert.equal((await liSaveNew.json()).ok, true);

  // 赵钰同样非全站管理员但有市场编辑权
  const zhao = await login(ZHAO_Y_ID);
  assert.equal(zhao.session.isAdmin, false);
  assert.equal(zhao.session.marketAccess.canEdit, true);
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(zhao), JSON.stringify({
    kind: 'page', groupId: 'market-cognition', slug: 'zhao-yu-page', title: '赵钰的市场页', content: '## 认知\n\n赵钰编写。\n',
  }))).status, 200, '赵钰可保存市场页面');

  // 越界写入全部 403
  const afterValidSaves = fs.readFileSync(path.join(repoDir, 'portal', 'catalog.json'));
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'page', groupId: 'guide', slug: 'li-guide-hack', title: '越权改指南', content: '正文',
  }))).status, 403, '不能新建非市场分组页面');
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'link', groupId: 'links', title: '越权外链', url: 'https://evil.example/mkt',
  }))).status, 403, '不能通过外链保存写非市场内容');
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'page', groupId: 'guide', slug: 'market-cognition-home', title: '搬走市场', content: '正文',
  }))).status, 403, '不能把市场页搬到非市场分组');
  const guideFirstSlug = loadCatalog(repoDir).groups.find((g) => g.id === 'guide').items[0].slug;
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'page', groupId: 'market-cognition', slug: guideFirstSlug, title: '搬进市场', content: '正文',
  }))).status, 403, '不能把非市场页搬进市场分组');
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(li), JSON.stringify({
    kind: 'page', groupId: 'market', slug: 'li-newgroup', title: '建新组', content: '正文', newGroup: { title: '新市场子组', dir: 'subx' },
  }))).status, 403, '不能创建新分组');
  assert.equal(fs.readFileSync(path.join(repoDir, 'portal', 'catalog.json')).equals(afterValidSaves), true, '所有越界尝试后 catalog 字节不变');

  // 其它管理接口一律拒绝
  assert.equal((await raw('POST', '/kb/api/admin/agent-tokens', saveHeaders(li), JSON.stringify({ label: '越权签发' }))).status, 403);
  assert.equal((await raw('GET', '/kb/api/admin/agent-tokens', { Cookie: li.cookie, 'X-Wanba': 'admin' })).status, 403);
  assert.equal((await raw('GET', '/kb/api/admin/status', { Cookie: li.cookie, 'X-Wanba': 'admin' })).status, 403);
  assert.equal((await raw('POST', '/kb/api/admin/import', saveHeaders(li), JSON.stringify({ groupId: 'market', dryRun: true }))).status, 403);
  assert.equal((await raw('POST', '/kb/api/save', saveHeaders(li), JSON.stringify({ kind: 'page' }))).status, 403);

  // 手机端市场编辑同样拒绝（沿用 canWrite 网络/设备约束）
  const mobileLi = await raw('POST', '/kb/api/admin/save', saveHeaders(li, {
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  }), JSON.stringify({ kind: 'page', groupId: 'market-assets', slug: 'li-mobile', title: '手机写', content: '正文' }));
  assert.equal(mobileLi.status, 403, '手机端市场编辑授权同样拒绝写入');

  // 附件上传允许（严格走白名单附件目录与类型校验）
  const upR = await raw('POST', '/kb/api/admin/upload?filename=' + encodeURIComponent('li-asset.txt'), {
    Cookie: li.cookie, Origin: cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': li.csrf,
    'Content-Type': 'application/octet-stream',
  }, Buffer.from('hello market asset'));
  assert.equal(upR.status, 200, await upR.clone().text());

  // 梁名珠：仅阅读权（非管理员），能看市场网页但不能走后台编辑接口
  const liang = await login(LIANG_MZ_ID);
  assert.equal(liang.session.isAdmin, false);
  assert.equal(liang.session.marketAccess.allowed, true);
  assert.equal(liang.session.marketAccess.canEdit, false);
  assert.equal((await raw('GET', '/kb/market/market-home', { Cookie: liang.cookie })).status, 200);
  assert.ok((await (await raw('GET', '/kb/', { Cookie: liang.cookie })).text()).includes('FULL_HOME_VIEW'));
  assert.equal((await raw('GET', '/kb/api/admin/portal', { Cookie: liang.cookie, 'X-Wanba': 'admin' })).status, 403);
  assert.equal((await raw('POST', '/kb/api/admin/save', saveHeaders(liang), JSON.stringify({
    kind: 'page', groupId: 'market-assets', slug: 'liang-hack', title: '越权', content: '正文',
  }))).status, 403);
});
