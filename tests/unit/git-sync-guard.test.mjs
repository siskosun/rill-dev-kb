import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadKbConfig } from '../../server/auth.mjs';
import { createKbServer, runChild } from '../../server/kb-server.mjs';
import { planSavePayload, writeFileAtomic } from '../../scripts/portal-store.ts';
import { parseEnvText, runDeployPrecheck } from '../../scripts/precheck-deploy.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN_OPEN_ID = 'ou_admin_guard_test';
const APP_SECRET = 'unit-test-feishu-secret-0123456789';
const SESSION_SECRET = 'unit-test-session-hmac-secret-64chars-0123456789abcdef';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function makeTempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rill-kb-${label}-`));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // 尽力清理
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
  const state = { codes: new Map(), tokens: new Map() };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input?.url || input));
    if (url.pathname === '/open-apis/authen/v2/oauth/token') {
      const body = JSON.parse(String(init.body || '{}'));
      const rec = state.codes.get(body.code);
      if (!rec) return jsonResponse(200, { code: 20003, msg: 'invalid grant' });
      state.codes.delete(body.code);
      const at = 'at_' + b64url(crypto.randomBytes(24));
      state.tokens.set(at, rec.user);
      return jsonResponse(200, { code: 0, access_token: at });
    }
    if (url.pathname === '/open-apis/authen/v1/user_info') {
      const at = String(init.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
      const user = state.tokens.get(at);
      if (!user) return jsonResponse(401, { code: 99991661 });
      return jsonResponse(200, { code: 0, data: user });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  return { fetchImpl, state };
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
      let cookiePath = '/';
      let maxAge;
      for (const attr of parts.slice(1)) {
        const aeq = attr.indexOf('=');
        const k = (aeq > 0 ? attr.slice(0, aeq) : attr).toLowerCase();
        const v = aeq > 0 ? attr.slice(aeq + 1) : '';
        if (k === 'path') cookiePath = v;
        if (k === 'max-age') maxAge = Number(v);
      }
      const key = `${name}::${cookiePath}`;
      if (maxAge !== undefined && maxAge <= 0) this.map.delete(key);
      else this.map.set(key, { name, value, path: cookiePath });
    }
  }
  headerFor(reqPath) {
    return [...this.map.values()]
      .filter((c) => reqPath === c.path || (reqPath.startsWith(c.path) && (c.path.endsWith('/') || reqPath[c.path.length] === '/')))
      .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
      .join('; ');
  }
}

function copySeedSources(destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(path.join(projectRoot, 'portal'), path.join(destDir, 'portal'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'docs', 'v1'), path.join(destDir, 'docs', 'v1'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}api`),
  });
  fs.writeFileSync(path.join(destDir, '.gitignore'), 'docs/v1/api/\ndocs/public/demos/\n');
  fs.copyFileSync(path.join(projectRoot, '.gitattributes'), path.join(destDir, '.gitattributes'));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(cwd, message) {
  git(cwd, ['add', '-A']);
  git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', message]);
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

async function setupSyncFixture(t, envOverrides = {}, kbOptions = {}) {
  const tmpDir = makeTempDir(t, 'sync');
  const bareDir = path.join(tmpDir, 'remote.git').replace(/\\/g, '/');
  git(tmpDir, ['init', '--bare', '-b', 'main', bareDir]);

  const seedDir = path.join(tmpDir, 'seed');
  copySeedSources(seedDir);
  git(seedDir, ['init', '-b', 'main']);
  git(seedDir, ['config', 'user.name', 'Seed']);
  git(seedDir, ['config', 'user.email', 'seed@example.com']);
  commitAll(seedDir, 'initial seed');
  git(seedDir, ['remote', 'add', 'origin', bareDir]);
  git(seedDir, ['push', '-u', 'origin', 'main']);

  const repoDir = path.join(tmpDir, 'server-repo');
  const clientDir = path.join(tmpDir, 'client-repo');
  git(tmpDir, ['clone', bareDir, repoDir]);
  git(tmpDir, ['clone', bareDir, clientDir]);
  for (const dir of [repoDir, clientDir]) {
    git(dir, ['config', 'core.autocrlf', 'false']);
  }
  git(clientDir, ['config', 'user.name', 'Client']);
  git(clientDir, ['config', 'user.email', 'client@example.com']);

  const releasesDir = path.join(tmpDir, 'releases');
  const initialDir = path.join(releasesDir, 'initial');
  fs.mkdirSync(initialDir, { recursive: true });
  fs.writeFileSync(path.join(initialDir, 'index.html'), '<html>initial</html>');
  const currentLink = path.join(tmpDir, 'current');
  fs.symlinkSync(initialDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir');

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
    ADMIN_FEISHU_IDS: ADMIN_OPEN_ID,
    TRUSTED_PROXIES: '127.0.0.1',
    REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '127.0.0.0/8,192.168.0.0/16,10.0.0.0/8',
    PC_IPS: '127.0.0.0/8,192.168.0.0/16',
    MOBILE_IPS: '',
    KB_REPO_DIR: repoDir,
    KB_RELEASES_DIR: releasesDir,
    KB_CURRENT_LINK: currentLink,
    KB_DATA_DIR: path.join(tmpDir, 'data'),
    KB_AUTO_BUILD: '0',
    KB_GIT_AUTOCOMMIT: '1',
    KB_GIT_PUSH: '1',
    KB_GIT_SYNC_DEBOUNCE_MS: '60000',
    KB_GIT_RECONCILE_INTERVAL_MS: '0',
    ...envOverrides,
  };
  const mock = createMockFeishuFetch();
  const config = loadKbConfig(baseEnv);
  const mod = createKbServer({ config, fetchImpl: mock.fetchImpl, ...kbOptions });
  await new Promise((resolve, reject) => {
    mod.server.once('error', reject);
    mod.server.listen(0, '127.0.0.1', resolve);
  });
  config.publicOrigin = `http://127.0.0.1:${mod.server.address().port}`;
  t.after(() => closeServer(mod.server));

  const fx = {
    tmpDir,
    bareDir,
    repoDir,
    clientDir,
    config,
    mock,
    mod,
    server: mod.server,
    baseEnv,
    token: null,
    jar: new CookieJar(),
    csrf: '',
    port: mod.server.address().port,
  };
  fx.token = mod.agentTokens.createToken({
    label: 'guard-test',
    ownerOpenId: ADMIN_OPEN_ID,
    ownerSubjectHash: 'subj_guard',
    ownerName: '管理员甲',
    ttlDays: 1,
  }).token;

  fx.req = async (method, p, { body, headers = {} } = {}) => {
    const h = {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '192.168.1.50',
      'X-Real-IP': '192.168.1.50',
      ...headers,
    };
    const cookie = fx.jar.headerFor(p.split('?')[0]);
    if (cookie) h.Cookie = cookie;
    if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${fx.port}${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    fx.jar.apply(res);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 非 JSON 响应
    }
    return { status: res.status, headers: res.headers, text, json };
  };

  // 飞书管理员登录（用于 /api/admin/status 与 /api/admin/import）
  const loginRes = await fx.req('GET', '/kb/auth/login');
  assert.equal(loginRes.status, 302);
  const authorizeUrl = new URL(loginRes.headers.get('location'));
  const state = authorizeUrl.searchParams.get('state');
  const challenge = authorizeUrl.searchParams.get('code_challenge');
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri');
  const code = 'code_' + b64url(crypto.randomBytes(16));
  mock.state.codes.set(code, { challenge, redirectUri, user: { open_id: ADMIN_OPEN_ID, name: '管理员甲', tenant_key: 'tenant_unit_001' } });
  const cbPath = new URL(redirectUri).pathname + `?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
  const cbRes = await fx.req('GET', cbPath);
  assert.ok(cbRes.status === 302 || cbRes.status === 200, `登录回调状态异常: ${cbRes.status}`);
  const sess = await fx.req('GET', '/kb/api/auth/session');
  assert.equal(sess.json?.isAdmin, true);
  fx.csrf = sess.json.csrfToken;

  fx.agentSave = (payload) =>
    fx.req('POST', '/kb/api/agent/save', {
      body: payload,
      headers: { Authorization: `Bearer ${fx.token}` },
    });
  fx.agentImport = (payload) =>
    fx.req('POST', '/kb/api/agent/import', {
      body: payload,
      headers: { Authorization: `Bearer ${fx.token}` },
    });
  fx.adminStatus = async () => (await fx.req('GET', '/kb/api/admin/status')).json;

  fx.waitFor = async (cond, timeoutMs = 15_000, desc = '条件满足') => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`等待超时: ${desc}（gitSyncState=${JSON.stringify(fx.mod.gitSyncState)}）`);
  };

  return fx;
}

function pagePayload(slug, title, content, extra = {}) {
  return {
    kind: 'page',
    groupId: 'guide',
    slug,
    title,
    summary: `${title}摘要`,
    emoji: '📄',
    content,
    ...extra,
  };
}

function clientPushPage(fx, slug, title, body, commitMsg = `client ${slug}`) {
  git(fx.clientDir, ['pull', '--ff-only', 'origin', 'main']);
  const plan = planSavePayload(pagePayload(slug, title, body), fx.clientDir, '2026-12-25T01:00:00.000Z');
  for (const f of plan.files) writeFileAtomic(path.join(fx.clientDir, f.path), f.content);
  commitAll(fx.clientDir, commitMsg);
  git(fx.clientDir, ['push', 'origin', 'main']);
  return git(fx.clientDir, ['rev-parse', 'HEAD']);
}

test('planSavePayload：无实质变化时保留旧 updatedAt 并返回 noop（files 为空）', (t) => {
  const tmp = makeTempDir(t, 'plan');
  const root = path.join(tmp, 'repo');
  copySeedSources(root);
  const p = pagePayload('byte-noop-page', '字节幂等测试页', '## 正文\n\n第一版内容\n');

  const plan1 = planSavePayload(p, root, '2026-12-25T02:00:00.000Z');
  assert.equal(plan1.noop, false);
  for (const f of plan1.files) writeFileAtomic(path.join(root, f.path), f.content);

  const plan2 = planSavePayload(p, root, '2026-12-25T03:00:00.000Z');
  assert.equal(plan2.noop, true);
  assert.equal(plan2.files.length, 0);
  assert.equal(plan2.item.updatedAt, '2026-12-25T02:00:00.000Z');
});

test('planSavePayload：派生文件漂移与非空字段修改触发写入，link 同样字节幂等', (t) => {
  const tmp = makeTempDir(t, 'plan2');
  const root = path.join(tmp, 'repo');
  copySeedSources(root);
  const p = pagePayload('byte-noop-page-2', '字节幂等测试页二', '## 正文\n\n内容A\n');
  const plan1 = planSavePayload(p, root, '2026-12-25T02:00:00.000Z');
  for (const f of plan1.files) writeFileAtomic(path.join(root, f.path), f.content);

  fs.appendFileSync(path.join(root, 'docs', 'v1', 'guide', '_meta.json'), '\n');
  const driftPlan = planSavePayload(p, root, '2026-12-25T03:00:00.000Z');
  assert.equal(driftPlan.noop, false, '派生 _meta.json 字节漂移时必须重新落盘对齐');
  for (const f of driftPlan.files) writeFileAtomic(path.join(root, f.path), f.content);

  const changedPlan = planSavePayload({ ...p, content: '## 正文\n\n内容B\n' }, root, '2026-12-25T04:00:00.000Z');
  assert.equal(changedPlan.noop, false);
  assert.equal(changedPlan.item.updatedAt, '2026-12-25T04:00:00.000Z');
  for (const f of changedPlan.files) writeFileAtomic(path.join(root, f.path), f.content);
  assert.equal(planSavePayload({ ...p, content: '## 正文\n\n内容B\n' }, root, '2026-12-25T05:00:00.000Z').noop, true);

  const link = { kind: 'link', groupId: 'links', title: '测试外链幂等', url: 'https://example.com/noop-link', summary: '链接摘要' };
  const l1 = planSavePayload(link, root, '2026-12-25T02:00:00.000Z');
  for (const f of l1.files) writeFileAtomic(path.join(root, f.path), f.content);
  const l2 = planSavePayload(link, root, '2026-12-25T06:00:00.000Z');
  assert.equal(l2.noop, true);
  assert.equal(l2.item.updatedAt, '2026-12-25T02:00:00.000Z');
});

test('同事双写场景收敛：外部已推同内容到 GitHub 后，令牌 save 先 ff 拉基线再判 noop，不产生重复提交', async (t) => {
  const fx = await setupSyncFixture(t);
  const p = pagePayload('colleague-skill-like', '技能系统设计规范', '## 推荐做法\n\n同事推送的正文内容。\n');

  // 同事在 client 仓库走 planSavePayload 生成正式页面并直接 push 到 GitHub（bare origin）
  const clientPlan = planSavePayload(p, fx.clientDir, '2026-12-25T05:51:55.000Z');
  for (const f of clientPlan.files) writeFileAtomic(path.join(fx.clientDir, f.path), f.content);
  commitAll(fx.clientDir, 'feat: colleague git push same page');
  git(fx.clientDir, ['push', 'origin', 'main']);
  const remoteSha = git(fx.clientDir, ['rev-parse', 'HEAD']);
  const serverHeadBefore = git(fx.repoDir, ['rev-parse', 'HEAD']);
  assert.notEqual(serverHeadBefore, remoteSha, '保存前服务器仓库确实落后于 GitHub');

  const res = await fx.agentSave(p);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.noop, true);
  assert.equal(res.json.gitCommitted, false);
  assert.equal(res.json.savedToGit, true);

  assert.equal(git(fx.repoDir, ['rev-parse', 'HEAD']), remoteSha, '服务器已先快进到同事的提交');
  assert.equal(git(fx.repoDir, ['rev-list', '--count', `${serverHeadBefore}..${remoteSha}`]), '1', '仅包含同事的 1 个提交，未额外生成 53afd64 式重复提交');
  await fx.mod.triggerReconcile();
  const st = await fx.adminStatus();
  assert.equal(st.gitRepo.ahead, 0);
  assert.equal(st.gitRepo.behind, 0);
  assert.equal(git(fx.repoDir, ['status', '--porcelain', '--untracked-files=no']), '', '工作区保持干净');
});

test('写前基线校验：纯落后时不同内容的网页保存先快进再提交，形成线性历史而非旧基线分叉', async (t) => {
  const fx = await setupSyncFixture(t);
  const clientSha = clientPushPage(fx, 'git-pushed-first', '先推 Git 的页面', '来自 Git 通道的内容');
  assert.notEqual(git(fx.repoDir, ['rev-parse', 'HEAD']), clientSha);

  const res = await fx.agentSave(pagePayload('token-save-after', '随后令牌保存的另一页', '来自令牌通道的新内容'));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.gitCommitted, true);
  const parentSha = git(fx.repoDir, ['rev-parse', 'HEAD~1']);
  assert.equal(parentSha, clientSha, '网页新提交的父提交必须是刚拉到的 GitHub 最新提交');

  await fx.mod.triggerReconcile();
  git(fx.clientDir, ['fetch', 'origin', 'main']);
  assert.equal(git(fx.clientDir, ['rev-parse', 'origin/main']), git(fx.repoDir, ['rev-parse', 'HEAD']), '后台同步把本地新提交推到了 GitHub');
});

test('写前基线校验：真分叉返回 409 零写入且不丢本地提交，无冲突时后台 reconcile 自动 rebase 收敛', async (t) => {
  const fx = await setupSyncFixture(t);
  // 服务器本地有一个未推送的 commit（只改已有 .md 文件，不碰 catalog.json，便于后续干净 rebase）
  const existingRel = git(fx.repoDir, ['ls-files', 'docs/v1/guide/*.md']).split('\n').find(Boolean);
  const existingAbs = path.join(fx.repoDir, existingRel);
  fs.appendFileSync(existingAbs, '\n<!-- LOCAL_UNPUSHED_MARK -->\n', 'utf8');
  commitAll(fx.repoDir, 'docs: local-only edit on existing guide page');
  const localHeadBefore = git(fx.repoDir, ['rev-parse', 'HEAD']);

  // 远端推一个新增页面的提交（只新增独立文件与 catalog/_meta，与上面那行 .md 修改不冲突）→ ahead=1 / behind=1 分叉
  clientPushPage(fx, 'remote-parallel', '远端并行新增页面', 'GitHub 上的并行修改');

  const rejected = await fx.agentSave(pagePayload('should-not-exist', '分叉期间不应写入的页', '不应落盘'));
  assert.equal(rejected.status, 409, rejected.text);
  assert.equal(rejected.json.code, 'base_diverged');
  assert.equal(rejected.json.savedToGit, false);
  assert.equal(rejected.json.gitCommitted, false);
  assert.equal(rejected.json.published, false);
  assert.equal(rejected.json.base.ahead, 1);
  assert.equal(rejected.json.base.behind, 1);
  assert.equal(
    fs.existsSync(path.join(fx.repoDir, 'docs', 'v1', 'guide', 'should-not-exist.md')),
    false,
    '409 时目标文件绝不能写盘',
  );

  // ensureSaveBaseFresh 在 base_diverged 时已投递后台 reconcile：无冲突自动 rebase + push 收敛
  await fx.waitFor(
    () => git(fx.repoDir, ['rev-parse', 'HEAD']) === git(fx.clientDir, ['ls-remote', 'origin', 'main']).split(/\s+/)[0]
      && !fx.mod.gitSyncState.running,
    20_000,
    '后台 reconcile 自动 rebase + push 使本地与 GitHub main 对齐',
  );
  const logSubjects = git(fx.repoDir, ['log', '--format=%s', '-10']);
  assert.ok(logSubjects.includes('local-only edit on existing guide page'), '本地独有提交被保留（rebase 重放成功）');
  assert.ok(logSubjects.includes('remote-parallel'), '远端新增提交也在历史里');
  assert.ok(!logSubjects.includes('分叉期间不应写入的页'), '被拒保存从未生成 commit');
  assert.ok(fs.readFileSync(existingAbs, 'utf8').includes('LOCAL_UNPUSHED_MARK'), '本地网页正文修改保留');
  assert.ok(fs.existsSync(path.join(fx.repoDir, 'docs', 'v1', 'guide', 'remote-parallel.md')), '远端新页面文件也已同步到服务器工作区');
  assert.notEqual(git(fx.repoDir, ['rev-parse', 'HEAD']), localHeadBefore);
  const st = await fx.adminStatus();
  assert.equal(st.gitRepo.ahead, 0);
  assert.equal(st.gitRepo.behind, 0);
});

test('save 与 import 写前基线保护：tracked 脏工作区双双 409 拒写；fetch 失败返回 503；未跟踪新 .md 可正常 import 且不误提交其他文件', async (t) => {
  const fx = await setupSyncFixture(t);

  // tracked 脏改动：直接改磁盘上的 catalog（未提交）
  const catalogAbs = path.join(fx.repoDir, 'portal', 'catalog.json');
  const originalCatalogText = fs.readFileSync(catalogAbs, 'utf8');
  fs.writeFileSync(catalogAbs, originalCatalogText.replace('"groups"', '"dirtyMarker": true, "groups"'));

  const dirtySave = await fx.agentSave(pagePayload('blocked-dirty-save', '脏工作区拒绝页', '内容'));
  assert.equal(dirtySave.status, 409);
  assert.equal(dirtySave.json.code, 'worktree_dirty');
  assert.equal(dirtySave.json.savedToGit, false);

  const dirtyImport = await fx.agentImport({ groupId: 'guide', dryRun: false });
  assert.equal(dirtyImport.status, 409, dirtyImport.text);
  assert.equal(dirtyImport.json.code, 'worktree_dirty');
  assert.equal(dirtyImport.json.gitCommitted, false);
  assert.equal(dirtyImport.json.savedToGit, false);
  assert.equal(fs.existsSync(path.join(fx.repoDir, 'docs', 'v1', 'guide', 'blocked-dirty-save.md')), false);

  // 恢复原 catalog 字节（模拟运维清理脏状态）
  fs.writeFileSync(catalogAbs, originalCatalogText);
  assert.equal(git(fx.repoDir, ['status', '--porcelain', '--untracked-files=no']), '');

  // origin 指向不存在路径制造 fetch 失败 -> 503 且零写入
  git(fx.repoDir, ['remote', 'set-url', 'origin', path.join(fx.tmpDir, 'missing-remote.git').replace(/\\/g, '/')]);
  const fetchFail = await fx.agentSave(pagePayload('blocked-fetch-fail', '无法核对基线页', '内容'));
  assert.equal(fetchFail.status, 503, fetchFail.text);
  assert.equal(fetchFail.json.code, 'base_check_unavailable');
  assert.equal(fetchFail.json.savedToGit, false);
  assert.equal(fs.existsSync(path.join(fx.repoDir, 'docs', 'v1', 'guide', 'blocked-fetch-fail.md')), false);
  git(fx.repoDir, ['remote', 'set-url', 'origin', fx.bareDir]);

  // import 流程允许未跟踪新 .md 落盘后被 import 精确暂存，根目录无关未跟踪文件不入 commit
  fs.writeFileSync(path.join(fx.repoDir, 'LOCAL_UNRELATED.txt'), 'do not commit');
  fs.writeFileSync(
    path.join(fx.repoDir, 'docs', 'v1', 'guide', 'imported-untracked.md'),
    '---\ntitle: "导入的未跟踪页"\ndescription: "通过导入接口登记"\n---\n\n正文内容。\n',
    'utf8',
  );
  const imp = await fx.agentImport({ groupId: 'guide', dryRun: false });
  assert.equal(imp.status, 200, imp.text);
  assert.equal(imp.json.ok, true);
  assert.equal(imp.json.gitCommitted, true);
  const committed = git(fx.repoDir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  assert.ok(committed.includes('docs/v1/guide/imported-untracked.md'), `导入的新 .md 必须进 commit，实际: ${committed.join(',')}`);
  assert.ok(committed.includes('portal/catalog.json'));
  assert.ok(!committed.includes('LOCAL_UNRELATED.txt'));
});

test('reconcile 冲突时 rebase --abort 保留网页本地提交，重启服务后 gitRepo.ahead/behind 与持久化错误依然可见', async (t) => {
  const fx = await setupSyncFixture(t);

  // 构造严格同行冲突：双方都改写同一个 .md 文件的标题行
  const firstMd = git(fx.repoDir, ['ls-files', 'docs/v1/guide/*.md']).split('\n').find(Boolean);
  assert.ok(firstMd, '仓库内存在已跟踪的 guide .md 文件');
  const targetRel = firstMd;
  const targetAbs = path.join(fx.repoDir, targetRel);

  const serverLines = fs.readFileSync(targetAbs, 'utf8').split('\n');
  serverLines[1] = 'title: "服务器本地网页标题修改"';
  fs.writeFileSync(targetAbs, serverLines.join('\n'), 'utf8');
  commitAll(fx.repoDir, 'docs: local title change on shared line');
  const localHeadAfterAmend = git(fx.repoDir, ['rev-parse', 'HEAD']);

  const clientFileAbs = path.join(fx.clientDir, targetRel);
  const cLines = fs.readFileSync(clientFileAbs, 'utf8').split('\n');
  cLines[1] = 'title: "远端 GitHub 标题修改"';
  fs.writeFileSync(clientFileAbs, cLines.join('\n'), 'utf8');
  commitAll(fx.clientDir, 'docs: remote title change on shared line');
  git(fx.clientDir, ['push', 'origin', 'main']);

  const rec = await fx.mod.triggerReconcile();
  assert.equal(rec.ok, false, '同一行冲突的 rebase 必须失败');
  assert.equal(git(fx.repoDir, ['rev-parse', 'HEAD']), localHeadAfterAmend, 'rebase --abort 后 HEAD 回到本地提交原 SHA');
  assert.equal(fs.existsSync(path.join(fx.repoDir, '.git', 'rebase-merge')), false, '无残留 rebase-merge');
  assert.ok(fs.readFileSync(targetAbs, 'utf8').includes('服务器本地网页标题修改'), '网页本地修改完整保留');

  const st1 = await fx.adminStatus();
  assert.equal(st1.gitRepo.ahead, 1);
  assert.equal(st1.gitRepo.behind, 1);
  assert.ok(st1.gitRepo.reconcileError, 'reconcileError 非空');

  // 重启服务（同一 dataDir / repoDir 新 createKbServer 实例）
  await closeServer(fx.server);
  const config2 = loadKbConfig({ ...fx.baseEnv, KB_GIT_RECONCILE_INTERVAL_MS: '0', KB_GIT_SYNC_DEBOUNCE_MS: '60000' });
  config2.publicOrigin = 'http://127.0.0.1:1';
  const mod2 = createKbServer({ config: config2, fetchImpl: fx.mock.fetchImpl });
  await new Promise((resolve, reject) => {
    mod2.server.once('error', reject);
    mod2.server.listen(0, '127.0.0.1', resolve);
  });
  config2.publicOrigin = `http://127.0.0.1:${mod2.server.address().port}`;
  t.after(() => closeServer(mod2.server));
  fx.port = mod2.server.address().port;
  fx.jar = new CookieJar();
  const loginRes = await fx.req('GET', '/kb/auth/login');
  const authorizeUrl = new URL(loginRes.headers.get('location'));
  const state = authorizeUrl.searchParams.get('state');
  const challenge = authorizeUrl.searchParams.get('code_challenge');
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri');
  const code = 'code_' + b64url(crypto.randomBytes(16));
  fx.mock.state.codes.set(code, { challenge, redirectUri, user: { open_id: ADMIN_OPEN_ID, name: '管理员甲', tenant_key: 'tenant_unit_001' } });
  await fx.req('GET', new URL(redirectUri).pathname + `?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);

  const stAfterRestart = await fx.adminStatus();
  assert.equal(stAfterRestart.gitSync.state, 'idle', '内存态 gitSyncState 重启归零（作为对照）');
  assert.equal(stAfterRestart.gitRepo.ahead, 1, '重启后 gitRepo.ahead 直接反映未推送本地提交');
  assert.equal(stAfterRestart.gitRepo.behind, 1, '重启后 gitRepo.behind 直接反映远端未拉提交');
  assert.ok(stAfterRestart.gitRepo.reconcileError, '重启后从磁盘加载的上次同步错误仍然可见（不失忆）');
});

test('周期定时器与防抖独立触发 reconcile（无需人工调用 reconcile 或再次 save）', async (t) => {
  const fx = await setupSyncFixture(t, {
    KB_GIT_RECONCILE_INTERVAL_MS: '800',
    KB_GIT_SYNC_DEBOUNCE_MS: '300',
  });

  // 1) 网页保存后由防抖自动 push 到 GitHub
  const s = await fx.agentSave(pagePayload('debounce-auto-push', '防抖自动推送验证页', '自动 push 正文'));
  assert.equal(s.status, 200);
  const localSha = git(fx.repoDir, ['rev-parse', 'HEAD']);
  const pushDeadline = Date.now() + 15_000;
  let remoteSha = '';
  while (Date.now() < pushDeadline) {
    remoteSha = git(fx.clientDir, ['ls-remote', 'origin', 'main']).split(/\s+/)[0];
    if (remoteSha === localSha) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(remoteSha, localSha, '防抖 reconcile 自动把网页提交推到了 GitHub');

  // 2) 外部直接 push 到 GitHub 后由周期定时器自动拉到服务器
  const externalSha = clientPushPage(fx, 'external-git-auto-pull', '外部 Git 推送自动上线', '从 GitHub 推送触发拉取');
  const pullDeadline = Date.now() + 15_000;
  let serverHead = git(fx.repoDir, ['rev-parse', 'HEAD']);
  while (Date.now() < pullDeadline) {
    serverHead = git(fx.repoDir, ['rev-parse', 'HEAD']);
    if (serverHead === externalSha) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(serverHead, externalSha, '周期定时器在无需人工调用 save 的情况下自动拉取外部 Git push');
});

test('Git push 自动发布：reconcile 拉取外部提交后按差异选构建模式、真实切换双视图 current symlink 并更新 lastPublish；无新提交不重复构建', async (t) => {
  const buildCalls = [];
  const mockBuildArtifacts = async (execNode, opts) => {
    buildCalls.push({ fullContentOnly: opts.fullContentOnly });
    for (const sub of ['market', 'public']) {
      const dir = path.join(opts.stagingDir, sub);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), `<html>built variant=${sub} full=${opts.fullContentOnly} n=${buildCalls.length}</html>`);
    }
    return { ok: true, failedVariant: '', durationMs: 12, results: [] };
  };

  const fx = await setupSyncFixture(
    t,
    { KB_AUTO_BUILD: '1', KB_GIT_RECONCILE_INTERVAL_MS: '0', KB_GIT_SYNC_DEBOUNCE_MS: '60000' },
    { buildDualVariantArtifacts: mockBuildArtifacts },
  );
  // 模拟已有完整构建产物（.gitignore 忽略，内容-only 快路径复用它们；缺产物时回退 full）
  fs.mkdirSync(path.join(fx.repoDir, 'docs', 'v1', 'api'), { recursive: true });
  fs.writeFileSync(path.join(fx.repoDir, 'docs', 'v1', 'api', 'index.md'), 'api');
  fs.mkdirSync(path.join(fx.repoDir, 'docs', 'public', 'demos', 'pool-dodge'), { recursive: true });
  fs.writeFileSync(path.join(fx.repoDir, 'docs', 'public', 'demos', 'pool-dodge', 'index.html'), '<html>demo</html>');
  const oldCurrent = fs.realpathSync(path.join(fx.tmpDir, 'current'));

  // 外部只推内容文件（.md + catalog + _meta）→ content-only 自动发布
  const remoteSha = clientPushPage(fx, 'auto-publish-content', '自动上线内容页', '外部推送后自动构建上线');
  const rec = await fx.mod.triggerReconcile();
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(buildCalls.length, 1);
  assert.equal(buildCalls[0].fullContentOnly, true, '纯 .md/catalog 变更走 content-only 快路径');
  assert.equal(git(fx.repoDir, ['rev-parse', 'HEAD']), remoteSha);
  const curLink = fs.realpathSync(path.join(fx.tmpDir, 'current'));
  assert.notEqual(curLink, oldCurrent, 'current symlink 已原子切换到新 release');
  assert.equal(fs.existsSync(path.join(curLink, 'market', 'index.html')), true);
  assert.equal(fs.existsSync(path.join(curLink, 'public', 'index.html')), true);
  assert.equal(fs.existsSync(path.join(curLink, 'public', 'market')), false);

  const persistedPublish = JSON.parse(fs.readFileSync(path.join(fx.config.dataDir, 'publish-state.json'), 'utf8'));
  assert.equal(persistedPublish.gitCommitSha, remoteSha);
  assert.equal(persistedPublish.buildMode, 'content-only');

  // 同事对该已上线页面再调一次相同内容 save → noop 且 published: true，不再构建、不再 commit
  const headBeforeDup = git(fx.repoDir, ['rev-parse', 'HEAD']);
  const dupSave = await fx.agentSave(pagePayload('auto-publish-content', '自动上线内容页', '外部推送后自动构建上线'));
  assert.equal(dupSave.status, 200, dupSave.text);
  assert.equal(dupSave.json.noop, true);
  assert.equal(dupSave.json.published, true);
  assert.equal(dupSave.json.gitCommitted, false);
  assert.equal(git(fx.repoDir, ['rev-parse', 'HEAD']), headBeforeDup);
  assert.equal(buildCalls.length, 1, 'noop 且当前 release 已对齐 HEAD 时不触发构建');

  // 外部推送触及后端代码文件 → 走 full 构建并标记 backendRestartRecommended
  fs.mkdirSync(path.join(fx.clientDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(fx.clientDir, 'server', 'dummy-restart-marker.txt'), 'backend code change');
  git(fx.clientDir, ['add', 'server/dummy-restart-marker.txt']);
  git(fx.clientDir, ['commit', '-m', 'chore(server): change backend file']);
  git(fx.clientDir, ['push', 'origin', 'main']);
  const rec2 = await fx.mod.triggerReconcile();
  assert.equal(rec2.ok, true, JSON.stringify(rec2));
  assert.equal(buildCalls.length, 2);
  assert.equal(buildCalls[1].fullContentOnly, false, '涉及 server/ 等非纯内容路径走 full 构建');
  const st = await fx.adminStatus();
  assert.equal(st.gitRepo.backendRestartRecommended, true);
  assert.equal(st.lastPublish.gitCommitSha, git(fx.repoDir, ['rev-parse', 'HEAD']));

  // HEAD 与 lastPublish 已一致时再次 reconcile 不再触发构建
  await fx.mod.triggerReconcile();
  assert.equal(buildCalls.length, 2);
});

test('runChild 超时终止进程并清理整个子进程组（POSIX 孙进程一并终止）', async () => {
  if (process.platform === 'win32') {
    const res = await runChild(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300, cwd: os.tmpdir() });
    assert.equal(res.timedOut, true);
    assert.equal(res.code, -2);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rill-child-'));
  try {
    const pidFile = path.join(tmp, 'grandchild.pid');
    const script = [
      'const { spawn } = require("node:child_process");',
      `const fs = require("node:fs");`,
      `const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('');
    const res = await runChild(process.execPath, ['-e', script], { timeoutMs: 800, cwd: tmp });
    assert.equal(res.timedOut, true);
    await new Promise((r) => setTimeout(r, 200));
    const grandPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(grandPid, 0), /ESRCH/, '超时后孙进程也已被进程组信号清理');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('precheck-deploy 预检：env 解析、Git 锁/脏状态拦截、飞书 token 与部门字段缺失拦截且不泄露 open_id', async (t) => {
  const parsed = parseEnvText('# comment\nFOO="bar baz"\nKB_MARKET_EDIT_OPEN_IDS=ou_a,ou_b\nBAD LINE\n');
  assert.equal(parsed.FOO, 'bar baz');
  assert.equal(parsed.KB_MARKET_EDIT_OPEN_IDS, 'ou_a,ou_b');
  assert.equal(parsed['BAD LINE'], undefined);

  const tmp = makeTempDir(t, 'precheck');
  const repo = path.join(tmp, 'repo');
  copySeedSources(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  commitAll(repo, 'init');

  const baseOpts = {
    env: {
      KB_REPO_DIR: repo,
      KB_GIT_BRANCH: 'main',
      KB_GIT_PUSH: '1',
      KB_MARKET_EDIT_OPEN_IDS: 'ou_editor_1',
      KB_MARKET_ACCESS_OPEN_IDS: 'ou_viewer_1,ou_viewer_2',
      ADMIN_FEISHU_IDS: 'ou_admin_probe',
      FEISHU_APP_ID: 'cli_test',
      FEISHU_APP_SECRET: 'secret_value',
    },
    envFile: path.join(tmp, 'nonexistent.env'),
    skipRemoteCheck: true,
    strict: true,
  };

  const missingDeptMock = async (url) => {
    if (String(url).includes('tenant_access_token')) return jsonResponse(200, { code: 0, tenant_access_token: 't-token' });
    return jsonResponse(200, { code: 0, data: { user: { name: '某用户' } } });
  };
  const deptFail = await runDeployPrecheck({ ...baseOpts, requireDepartmentScope: true, fetchImpl: missingDeptMock });
  assert.equal(deptFail.ok, false);
  const deptCheck = deptFail.checks.find((c) => c.name === 'feishu-department-scope');
  assert.equal(deptCheck.ok, false);
  assert.match(deptCheck.detail, /contact:user\.department:readonly/);
  assert.ok(!JSON.stringify(deptFail).includes(ADMIN_OPEN_ID));
  assert.ok(!JSON.stringify(deptFail).includes('ou_admin_probe'), '输出不得泄露完整 open_id');
  assert.ok(!JSON.stringify(deptFail).includes('secret_value'));

  const okDeptMock = async (url) => {
    if (String(url).includes('tenant_access_token')) return jsonResponse(200, { code: 0, tenant_access_token: 't-token' });
    return jsonResponse(200, { code: 0, data: { user: { department_ids: ['od_1'] } } });
  };
  const deptPass = await runDeployPrecheck({ ...baseOpts, requireDepartmentScope: true, fetchImpl: okDeptMock });
  assert.equal(deptPass.ok, true);

  // tracked 脏文件与 index.lock 拦截
  fs.writeFileSync(path.join(repo, 'portal', 'catalog.json'), '{broken');
  const dirtyPre = await runDeployPrecheck({ ...baseOpts, requireDepartmentScope: false, fetchImpl: okDeptMock });
  assert.equal(dirtyPre.ok, false);
  assert.equal(dirtyPre.checks.find((c) => c.name === 'git-worktree').ok, false);

  git(repo, ['checkout', '--', 'portal/catalog.json']);
  fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
  const lockPre = await runDeployPrecheck({ ...baseOpts, fetchImpl: okDeptMock });
  assert.equal(lockPre.ok, false);
  assert.match(lockPre.checks.find((c) => c.name === 'git-worktree').detail, /index\.lock/);
});
