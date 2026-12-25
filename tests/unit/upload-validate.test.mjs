import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadKbConfig } from '../../server/auth.mjs';
import { createKbServer } from '../../server/kb-server.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SECRET = 'upload-test-secret-0123456789';
const SESSION_SECRET = 'upload-test-session-secret-64chars-0123456789abcdef';
const ADMIN_OPEN_ID = 'ou_up_admin_001';
const EMP_OPEN_ID = 'ou_up_emp_002';

function jsonRes(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function makeMockFetch() {
  const codes = new Map();
  const tokens = new Map();
  const users = {
    [ADMIN_OPEN_ID]: { open_id: ADMIN_OPEN_ID, name: '上传管理员', tenant_key: 'tenant_upload_1' },
    [EMP_OPEN_ID]: { open_id: EMP_OPEN_ID, name: '普通员工', tenant_key: 'tenant_upload_1' },
  };
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(String(input?.url || input));
    if (u.pathname.endsWith('/token')) {
      const b = JSON.parse(String(init.body || '{}'));
      const rec = codes.get(b.code);
      if (!rec) return jsonRes({ code: 20003 });
      codes.delete(b.code);
      const at = 'at_' + b.code;
      tokens.set(at, rec.user);
      return jsonRes({ code: 0, access_token: at });
    }
    if (u.pathname.endsWith('/user_info')) {
      const at = String(init.headers?.Authorization || '').replace(/^Bearer /, '');
      const user = tokens.get(at);
      return jsonRes({ code: user ? 0 : 401, data: user || undefined });
    }
    return jsonRes({ code: 404 });
  };
  return { fetchImpl, codes, tokens, users };
}

function cookiesFrom(res) {
  return (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((c) => {
    const [pair, ...attrs] = c.split(';').map((s) => s.trim());
    const eq = pair.indexOf('=');
    return { name: pair.slice(0, eq), value: pair.slice(eq + 1), line: pair };
  });
}

async function startUploadFixture(t, overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-upload-test-'));
  t.after(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'portal'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'portal', 'catalog.json'), path.join(repoDir, 'portal', 'catalog.json'));
  fs.cpSync(path.join(projectRoot, 'docs', 'v1'), path.join(repoDir, 'docs', 'v1'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}api`),
  });
  // 同步派生文件，保证初始目录一致
  const { writeCatalogAndDerived } = await import('../../scripts/portal-store.ts');
  const catalog = JSON.parse(fs.readFileSync(path.join(repoDir, 'portal', 'catalog.json'), 'utf8'));
  writeCatalogAndDerived(catalog, repoDir);

  const releasesDir = path.join(tmp, 'releases');
  fs.mkdirSync(path.join(releasesDir, 'initial'), { recursive: true });
  fs.writeFileSync(path.join(releasesDir, 'initial', 'index.html'), '<html>init</html>');

  const cfg = loadKbConfig({
    HOST: '127.0.0.1', PORT: '0', KB_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    KB_BASE_PATH: '/kb', KB_OAUTH_CALLBACK_PATH: '/auth/callback',
    AUTH_MODE: 'feishu', FEISHU_APP_ID: 'cli_up_test', FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_TENANT_KEY: 'tenant_upload_1', AUTH_SESSION_SECRET: SESSION_SECRET,
    ADMIN_FEISHU_IDS: `${ADMIN_OPEN_ID},ou_second_admin`, KB_ALLOW_CUSTOM_FEISHU_URLS: '1',
    TRUSTED_PROXIES: '127.0.0.1', REQUIRE_PRIVATE_IP: '1',
    ALLOWED_CIDRS: '192.168.0.0/16,10.0.0.0/8', PC_IPS: '192.168.0.0/16',
    KB_AGENT_API_TOKEN: 'legacy_read_only_token_123456',
    KB_REPO_DIR: repoDir, KB_RELEASES_DIR: releasesDir, KB_CURRENT_LINK: path.join(tmp, 'current'),
    KB_DATA_DIR: path.join(tmp, 'data'),
    KB_AUTO_BUILD: '0', KB_GIT_AUTOCOMMIT: '0', KB_GIT_PUSH: '0',
    ...overrides,
  });
  const mock = makeMockFetch();
  const { server, agentTokens, gitSyncState } = createKbServer({ config: cfg, fetchImpl: mock.fetchImpl });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  cfg.publicOrigin = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }));

  async function raw(method, p, headers = {}, body) {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: {
        'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.168.1.88', 'X-Real-IP': '192.168.1.88',
        ...headers,
      },
      body,
      redirect: 'manual',
    });
    return res;
  }

  async function loginCookie(openId) {
    const r1 = await raw('GET', '/kb/auth/login');
    const loc = new URL(r1.headers.get('location'));
    const st = loc.searchParams.get('state');
    const code = 'c_' + Math.random().toString(36).slice(2, 10);
    mock.codes.set(code, { user: mock.users[openId] });
    const cookies = cookiesFrom(r1).map((c) => c.line).join('; ');
    const r2 = await raw('GET', `/auth/callback?code=${code}&state=${encodeURIComponent(st)}`, { Cookie: cookies });
    const sessCookies = cookiesFrom(r2).filter((c) => c.name === 'rill_kb_session').map((c) => c.line).join('; ');
    const s = await (await raw('GET', '/kb/api/auth/session', { Cookie: sessCookies })).json();
    return { cookie: sessCookies, csrf: s.csrfToken };
  }

  return { cfg, port, repoDir, tmp, raw, loginCookie, agentTokens, gitSyncState };
}

test('附件上传：权限/类型/大小/二进制完整/中文文件名/去重/目录安全', async (t) => {
  const fx = await startUploadFixture(t, { KB_MAX_UPLOAD_BYTES: '1024' });
  const admin = await fx.loginCookie(ADMIN_OPEN_ID);
  const emp = await fx.loginCookie(EMP_OPEN_ID);

  const empUp = await fx.raw('POST', '/kb/api/admin/upload', {
    Cookie: emp.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': emp.csrf,
    'Content-Type': 'application/octet-stream', 'X-Rill-File-Name': encodeURIComponent('a.txt'),
  }, Buffer.from('abc'));
  assert.equal(empUp.status, 403);

  const readOnlyUp = await fx.raw('POST', '/kb/api/agent/upload', {
    Authorization: 'Bearer legacy_read_only_token_123456', 'Content-Type': 'application/octet-stream', 'X-Rill-File-Name': 'a.txt',
  }, Buffer.from('abc'));
  assert.equal(readOnlyUp.status, 401, '旧只读 token 不能上传');

  // 签发 Agent 编辑令牌
  const mintR = await fx.raw('POST', '/kb/api/admin/agent-tokens', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ label: '上传Agent', expiresInDays: 7 }));
  const { token: agentToken } = await mintR.json();
  const bearerH = { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/octet-stream' };

  // 中文文件名 + 非 UTF8 二进制内容完整性
  const bin1 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x80, 0x7f, 0x0d, 0x0a, 0x1a]);
  const r1 = await fx.raw('POST', '/kb/api/agent/upload?filename=' + encodeURIComponent('我的技能.zip'), { ...bearerH }, bin1);
  assert.equal(r1.status, 200, await r1.clone().text());
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.attachment.fileName, '我的技能.zip');
  assert.ok(j1.attachment.markdownSnippet.startsWith('[下载 我的技能.zip](/attachments/'));
  assert.ok(j1.attachment.publicUrl.includes('/kb/attachments/'));
  const disk1 = fs.readFileSync(path.join(fx.repoDir, j1.attachment.repoRelPath));
  assert.equal(Buffer.compare(disk1, bin1), 0, '上传落盘字节与原始二进制完全一致');

  // 同名同内容去重复用；同名不同内容自动加哈希不覆盖旧文件
  const rReuse = await (await fx.raw('POST', '/kb/api/agent/upload?filename=' + encodeURIComponent('我的技能.zip'), { ...bearerH }, bin1)).json();
  assert.equal(rReuse.attachment.reused, true);
  assert.equal(rReuse.attachment.fileName, j1.attachment.fileName);

  const bin2 = Buffer.from(bin1.map((x) => x ^ 1));
  const jDiff = await (await fx.raw('POST', '/kb/api/agent/upload?filename=' + encodeURIComponent('我的技能.zip'), { ...bearerH }, bin2)).json();
  assert.notEqual(jDiff.attachment.fileName, j1.attachment.fileName, '同名不同内容必须换文件名防覆盖');
  assert.ok(fs.existsSync(path.join(fx.repoDir, j1.attachment.repoRelPath)), '旧文件未被覆盖');

  // 路径穿越文件名被清洗在 attachments 目录内
  const jTrav = await (await fx.raw('POST', '/kb/api/agent/upload?filename=' + encodeURIComponent('../../evil.txt'), { ...bearerH }, Buffer.from('safe'))).json();
  assert.equal(jTrav.ok, true);
  assert.equal(jTrav.attachment.fileName, 'evil.txt');
  assert.ok(jTrav.attachment.repoRelPath.startsWith('docs/public/attachments/'));

  // 禁止 exe 与超限（>1024 字节）
  const badExt = await fx.raw('POST', '/kb/api/agent/upload?filename=evil.exe', { ...bearerH }, Buffer.from('MZ...'));
  assert.equal(badExt.status, 400);
  const tooBig = await fx.raw('POST', '/kb/api/agent/upload?filename=big.txt', { ...bearerH }, Buffer.alloc(2048, 1));
  assert.equal(tooBig.status, 413, '超过上限返回 413');

  // 网页管理员带 session+CSRF 的 octet-stream 上传（checkMutationOrigin 支持 octet-stream）
  const webUp = await fx.raw('POST', '/kb/api/admin/upload', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf,
    'Content-Type': 'application/octet-stream', 'X-Rill-File-Name': encodeURIComponent('网页上传.pdf'),
  }, Buffer.from('%PDF-1.4 fake test'));
  assert.equal(webUp.status, 200, await webUp.clone().text());

  // 越权：Bearer 令牌不能走网页上传接口
  const tokenOnWebUp = await fx.raw('POST', '/kb/api/admin/upload', {
    ...bearerH, Origin: fx.cfg.publicOrigin,
  }, bin1);
  assert.equal(tokenOnWebUp.status, 401);
});

test('秒级预检 validate：死链/伪协议/代码块豁免/附件识别/URL 提取建议/权限', async (t) => {
  const fx = await startUploadFixture(t);
  const admin = await fx.loginCookie(ADMIN_OPEN_ID);
  const mintR = await fx.raw('POST', '/kb/api/admin/agent-tokens', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ label: '预检Agent', expiresInDays: 7 }));
  const { token: agentToken } = await mintR.json();
  const bh = { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' };

  // 先上传一个附件供正文引用
  await fx.raw('POST', '/kb/api/agent/upload?filename=guide-pack.zip', { ...bh, 'Content-Type': 'application/octet-stream' }, Buffer.from('PK fake zip content'));

  const postVal = (body) => fx.raw('POST', '/kb/api/agent/validate', bh, JSON.stringify(body)).then((r) => r.json());

  const good = await postVal({
    kind: 'page', groupId: 'guide', slug: 'valid-page', title: '有效页', content:
      '## 正文\n\n- [已有页](/guide/getting-started)\n- [下载附件](/attachments/guide-pack.zip)\n- [飞书](https://moqipobing.feishu.cn/docx/abc)\n\n```markdown\n[代码里的假链接](/guide/nonexistent-in-code)\n```\n',
  });
  assert.equal(good.valid, true, JSON.stringify(good.errors));

  const bad = await postVal({
    kind: 'page', groupId: 'guide', slug: 'Bad_Slug', title: '', content: '链接：[不存在](/guide/no-such-page-xyz-123) 与 [危险](javascript:alert(1))',
  });
  assert.equal(bad.valid, false);
  const errText = bad.errors.join('\n');
  assert.ok(errText.includes('/guide/no-such-page-xyz-123'), '应指出具体失效内部链接');
  assert.ok(errText.includes('javascript:'), '应指出不安全协议');

  const badLink = await postVal({ kind: 'link', groupId: 'links', title: '测试链接', url: '点这里 https://example.com/ok 查看详情' });
  assert.equal(badLink.valid, false);
  assert.equal(badLink.suggestedUrl, 'https://example.com/ok', '预检给出从混杂文本提取出的建议 URL');

  // 网页管理员的预检走 session + CSRF
  const webVal = await fx.raw('POST', '/kb/api/admin/validate', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ kind: 'link', groupId: 'links', title: '正常外链', url: 'https://example.com' }));
  assert.equal(webVal.status, 200);
  assert.equal((await webVal.json()).valid, true);
});

import { shouldUseContentBuild } from '../../server/kb-server.mjs';

test('shouldUseContentBuild 快路径判定：仅纯 .md 页面或外链且已有 demo/API 产物时走快路径', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rkb-fast-dec-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const okMd = { kind: 'page', item: { file: 'guide/new-note.md' } };
  assert.equal(shouldUseContentBuild(okMd, tmp, true), false, '缺少 demo/API 目录时必须回退完整构建');
  fs.mkdirSync(path.join(tmp, 'docs', 'public', 'demos', 'pool-dodge'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'docs', 'v1', 'api', 'classes'), { recursive: true });
  assert.equal(shouldUseContentBuild(okMd, tmp, true), true, '纯 .md 页面且产物齐全可走快路径');
  assert.equal(shouldUseContentBuild({ kind: 'link', item: {} }, tmp, true), true, '外链保存可走快路径');
  assert.equal(shouldUseContentBuild({ kind: 'page', item: { file: 'guide/custom.mdx' } }, tmp, true), false, 'MDX 交互页保守走完整构建');
  assert.equal(shouldUseContentBuild(okMd, tmp, false), false, 'KB_FAST_CONTENT_BUILD 关闭时回退完整构建');
});

test('后台 Git 防抖推送：HTTP 保存立即返回，后台自动合并推送且多次保存都到远端', async (t) => {
  const fx = await startUploadFixture(t, {
    KB_GIT_AUTOCOMMIT: '1',
    KB_GIT_PUSH: '1',
    KB_GIT_SYNC_DEBOUNCE_MS: '50',
  });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(fx.repoDir, ['init', '-b', 'main']);
  git(fx.repoDir, ['config', 'user.name', 'Test']);
  git(fx.repoDir, ['config', 'user.email', 'test@example.com']);
  git(fx.repoDir, ['add', '-A']);
  git(fx.repoDir, ['commit', '-m', 'init']);
  const remoteBare = path.join(fx.tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteBare]);
  git(fx.repoDir, ['remote', 'add', 'origin', remoteBare.replace(/\\/g, '/')]);
  git(fx.repoDir, ['push', '-u', 'origin', 'main']);

  const admin = await fx.loginCookie(ADMIN_OPEN_ID);
  const headers = { Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json' };

  const r1 = await fx.raw('POST', '/kb/api/admin/save', headers, JSON.stringify({
    kind: 'link', groupId: 'links', title: '后台同步外链一', url: 'https://example.com/async-1',
  }));
  assert.equal(r1.status, 200);
  const b1 = await r1.json();
  assert.equal(b1.gitCommitted, true);
  assert.equal(b1.gitPushScheduled, true);
  assert.equal(b1.gitPushed, false, 'HTTP 返回时不等待后台 Git 网络推送');

  // 紧接着再保存一次，验证后台推送不会与前台 git commit 冲突，且最终两笔提交都到远端
  const r2 = await fx.raw('POST', '/kb/api/admin/save', headers, JSON.stringify({
    kind: 'link', groupId: 'links', title: '后台同步外链二', url: 'https://example.com/async-2',
  }));
  assert.equal(r2.status, 200);

  const localHead = git(fx.repoDir, ['rev-parse', 'HEAD']);
  let remoteHead = '';
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    remoteHead = git(remoteBare, ['rev-parse', 'main']);
    if (remoteHead === localHead) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(remoteHead, localHead, '后台同步后远端 HEAD 追上本地最新 HEAD（两次提交都已推送）');
  assert.equal(git(remoteBare, ['log', '-2', '--format=%s']).split(String.fromCharCode(10)).length, 2);
  const sDeadline = Date.now() + 3000;
  while (Date.now() < sDeadline && fx.gitSyncState.state !== 'ok') {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(fx.gitSyncState.state, 'ok', '后台 Git 同步最终状态应为 ok: ' + JSON.stringify(fx.gitSyncState));
});

test('批量导入接口 import：鉴权隔离、dry-run 不写盘、默认事务失败零改动、正式导入后可读', async (t) => {
  const fx = await startUploadFixture(t);
  const admin = await fx.loginCookie(ADMIN_OPEN_ID);
  const emp = await fx.loginCookie(EMP_OPEN_ID);
  const jsonH = { 'Content-Type': 'application/json' };

  const noAuth = await fx.raw('POST', '/kb/api/agent/import', jsonH, JSON.stringify({ groupId: 'guide' }));
  assert.equal(noAuth.status, 401, '无令牌调 agent/import 401');

  const readOnly = await fx.raw('POST', '/kb/api/agent/import', {
    ...jsonH, Authorization: 'Bearer legacy_read_only_token_123456',
  }, JSON.stringify({ groupId: 'guide' }));
  assert.equal(readOnly.status, 401, '旧只读 token 不能批量导入');

  const adminNoSession = await fx.raw('POST', '/kb/api/admin/import', jsonH, JSON.stringify({ groupId: 'guide' }));
  assert.equal(adminNoSession.status, 401, '无 session 调 admin/import 401');

  const empCall = await fx.raw('POST', '/kb/api/admin/import', {
    ...jsonH, Cookie: emp.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': emp.csrf,
  }, JSON.stringify({ groupId: 'guide' }));
  assert.equal(empCall.status, 403, '普通员工不能调 admin/import');

  const adminNoCsrf = await fx.raw('POST', '/kb/api/admin/import', {
    ...jsonH, Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin',
  }, JSON.stringify({ groupId: 'guide' }));
  assert.equal(adminNoCsrf.status, 403, 'admin/import 必须校验 CSRF');

  const mintR = await fx.raw('POST', '/kb/api/admin/agent-tokens', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, ...jsonH,
  }, JSON.stringify({ label: '批量导入Agent', expiresInDays: 7 }));
  const { token: agentToken } = await mintR.json();
  const bh = { ...jsonH, Authorization: `Bearer ${agentToken}` };

  const guideDir = path.join(fx.repoDir, 'docs', 'v1', 'guide');
  fs.writeFileSync(path.join(guideDir, 'import-ok-a.md'), '---\ntitle: "导入甲"\ndescription: "摘要甲"\n---\n\n## 正文\n\n导入甲正文。\n');
  fs.writeFileSync(path.join(guideDir, 'import-ok-b.mdx'), '# 导入乙标题\n\n导入乙正文。\n');
  const catPath = path.join(fx.repoDir, 'portal', 'catalog.json');
  const catBefore = fs.readFileSync(catPath);

  const dryR = await fx.raw('POST', '/kb/api/agent/import', bh, JSON.stringify({ groupId: 'guide', dryRun: true }));
  assert.equal(dryR.status, 200, await dryR.clone().text());
  const dryJ = await dryR.json();
  assert.equal(dryJ.ok, true);
  assert.equal(dryJ.importedCount, 2);
  assert.equal(dryJ.published, false);
  assert.equal(dryJ.gitCommitted, false);
  assert.equal(fs.readFileSync(catPath).equals(catBefore), true, 'dry-run 不修改 catalog');

  // Venus 坏文件默认整批拒绝且不写盘、不触发构建
  fs.writeFileSync(path.join(fx.repoDir, 'docs', 'v1', 'venus', 'venus-exp-badimport.md'), '---\ntitle: 缺字段\n---\n\n只有普通正文。\n');
  const badR = await fx.raw('POST', '/kb/api/agent/import', bh, JSON.stringify({ groupId: 'venus' }));
  assert.equal(badR.status, 400);
  const badJ = await badR.json();
  assert.equal(badJ.ok, false);
  assert.equal(badJ.importedCount, 0);
  assert.ok(badJ.skipped.length >= 1);
  assert.equal(fs.readFileSync(catPath).equals(catBefore), true, '校验失败不修改 catalog');

  const realR = await fx.raw('POST', '/kb/api/agent/import', bh, JSON.stringify({ groupId: 'guide' }));
  assert.equal(realR.status, 200, await realR.clone().text());
  const realJ = await realR.json();
  assert.equal(realJ.ok, true);
  assert.equal(realJ.importedCount, 2);
  assert.deepEqual(realJ.imported.map((x) => x.slug).sort(), ['import-ok-a', 'import-ok-b']);
  assert.equal(realJ.published, false, 'KB_AUTO_BUILD=0 时不发布');

  const pageR = await fx.raw('GET', '/kb/api/agent/page?group=guide&slug=import-ok-b', {
    Authorization: `Bearer ${agentToken}`,
  });
  assert.equal(pageR.status, 200);
  const pageJ = await pageR.json();
  assert.equal(pageJ.page.title, '导入乙标题');
  assert.equal(pageJ.page.isMdx, true);
  assert.ok(pageJ.page.content.includes('导入乙正文'));

  // 网页管理员 session + CSRF 也可调用 admin/import（noop 幂等返回）
  const adminImportR = await fx.raw('POST', '/kb/api/admin/import', {
    ...jsonH, Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf,
  }, JSON.stringify({ groupId: 'guide' }));
  assert.equal(adminImportR.status, 200, await adminImportR.clone().text());
  const adminImportJ = await adminImportR.json();
  assert.equal(adminImportJ.ok, true);
  assert.equal(adminImportJ.noop, true);

  // Bearer 令牌不能调用 admin/import
  const tokenOnAdmin = await fx.raw('POST', '/kb/api/admin/import', bh, JSON.stringify({ groupId: 'guide' }));
  assert.equal(tokenOnAdmin.status, 401);
});

test('批量导入接口 Git 集成：只提交 portal/docs 白名单、立即返回、后台同步推送远端', async (t) => {
  const fx = await startUploadFixture(t, {
    KB_GIT_AUTOCOMMIT: '1',
    KB_GIT_PUSH: '1',
    KB_GIT_SYNC_DEBOUNCE_MS: '50',
  });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(fx.repoDir, ['init', '-b', 'main']);
  git(fx.repoDir, ['config', 'user.name', 'Test']);
  git(fx.repoDir, ['config', 'user.email', 'test@example.com']);
  git(fx.repoDir, ['add', '-A']);
  git(fx.repoDir, ['commit', '-m', 'init']);
  const remoteBare = path.join(fx.tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteBare]);
  git(fx.repoDir, ['remote', 'add', 'origin', remoteBare.split('\\').join('/')]);
  git(fx.repoDir, ['push', '-u', 'origin', 'main']);

  // 白名单外的未跟踪脚本文件不能被 git add 混进提交
  fs.mkdirSync(path.join(fx.repoDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(fx.repoDir, 'scripts', 'unrelated-local.txt'), 'local only');

  const guideDir = path.join(fx.repoDir, 'docs', 'v1', 'guide');
  fs.writeFileSync(path.join(guideDir, 'import-git-a.md'), '---\ntitle: "Git导入甲"\n---\n\n正文甲。\n');

  const admin = await fx.loginCookie(ADMIN_OPEN_ID);
  const mintR = await fx.raw('POST', '/kb/api/admin/agent-tokens', {
    Cookie: admin.cookie, Origin: fx.cfg.publicOrigin, 'X-Wanba': 'admin', 'X-Wanba-CSRF': admin.csrf, 'Content-Type': 'application/json',
  }, JSON.stringify({ label: '导入GitAgent', expiresInDays: 7 }));
  const { token: agentToken } = await mintR.json();

  const res = await fx.raw('POST', '/kb/api/agent/import', {
    Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json',
  }, JSON.stringify({ groupId: 'guide' }));
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.importedCount, 1);
  assert.equal(body.gitCommitted, true);
  assert.equal(body.gitPushed, false);
  assert.equal(body.gitPushScheduled, true);

  const filesInCommit = git(fx.repoDir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  assert.ok(filesInCommit.length >= 2, '包含新页面与 catalog');
  assert.ok(filesInCommit.every((f) => f.startsWith('portal/') || f.startsWith('docs/')), '只提交 portal/ 与 docs/ 文件');
  assert.equal(git(fx.repoDir, ['log', '-1', '--format=%an']), '上传管理员', '提交作者为令牌归属管理员');

  const localHead = git(fx.repoDir, ['rev-parse', 'HEAD']);
  let remoteHead = '';
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    remoteHead = git(remoteBare, ['rev-parse', 'main']);
    if (remoteHead === localHead) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(remoteHead, localHead, '后台防抖推送把导入提交同步到远端');
  assert.equal(fs.existsSync(path.join(fx.repoDir, 'scripts', 'unrelated-local.txt')), true);
});
