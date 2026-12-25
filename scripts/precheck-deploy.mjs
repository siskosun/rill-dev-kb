import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;

export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function listIds(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function runGitSync(args, cwd, timeoutMs = 15_000, spawnImpl = spawnSync) {
  const res = spawnImpl('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: res.status === 0 && !res.error,
    code: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    error: res.error ? String(res.error.message || res.error) : '',
  };
}

/**
 * 上线前只读预检（不打印密钥或完整 open_id）：
 * - Git 工作区/rebase 状态检查，避免带残留锁或分叉工作区停服拉取；
 * - 可选 git ls-remote 验证 deploy key 与 GitHub 可达性（不写 .git）；
 * - 市场白名单 open_id 格式检查；
 * - 飞书 tenant_access_token 只读获取；开启部门模式或 --require-department-scope 时实测 department_ids 字段可读。
 */
export async function runDeployPrecheck(options = {}) {
  const envInput = options.env || process.env;
  const spawnImpl = options.spawnImpl || spawnSync;
  const fetchImpl = options.fetchImpl || fetch;
  const strict = Boolean(options.strict);
  const envFile = options.envFile || envInput.KB_ENV_FILE || '/etc/rill-dev-kb.env';
  let fileEnv = {};
  if (envFile && fs.existsSync(envFile)) {
    try {
      fileEnv = parseEnvText(fs.readFileSync(envFile, 'utf8'));
    } catch {
      // 无权限读环境文件时退回 process.env
    }
  }
  const env = { ...fileEnv, ...envInput };
  const repoDir = path.resolve(env.KB_REPO_DIR || '/opt/rill-dev-kb/repo');
  const branch = env.KB_GIT_BRANCH || 'main';
  const checks = [];
  const push = (name, ok, detail, skipped = false) => checks.push({ name, ok, skipped, detail });

  const hasGitDir = fs.existsSync(path.join(repoDir, '.git'));
  if (!hasGitDir) {
    if (strict) push('git-worktree', false, `${repoDir} 不是 Git 仓库`);
    else push('git-worktree', true, `${repoDir} 非 Git 目录，跳过 Git 状态预检`, true);
  } else {
    const gitOk = (args, timeoutMs) => runGitSync(args, repoDir, timeoutMs, spawnImpl);
    const markers = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'index.lock'].filter((m) =>
      fs.existsSync(path.join(repoDir, '.git', m)),
    );
    if (markers.length) {
      push('git-worktree', false, `.git 存在未完成状态/锁文件：${markers.join(', ')}（需先确认无 git 进程再处理）`);
    } else {
      const branchRes = gitOk(['rev-parse', '--abbrev-ref', 'HEAD'], 10_000);
      const statusRes = gitOk(['status', '--porcelain', '--untracked-files=no'], 10_000);
      const dirtyCount = statusRes.ok ? statusRes.stdout.split('\n').filter(Boolean).length : -1;
      const branchOk = branchRes.ok && branchRes.stdout === branch;
      push(
        'git-worktree',
        branchOk && statusRes.ok && dirtyCount === 0,
        branchOk
          ? `分支 ${branch}，tracked 未提交改动 ${dirtyCount} 个${dirtyCount === 0 ? '' : '（需先由运维提交或移走，禁止 reset --hard）'}`
          : `当前分支为 ${branchRes.stdout || branchRes.stderr || '未知'}，期望 ${branch}`,
      );
    }

    const remoteCheckWanted = env.KB_GIT_PUSH !== '0' && env.KB_GIT_PUSH !== 'false' && !options.skipRemoteCheck;
    if (remoteCheckWanted) {
      const ls = runGitSync(['ls-remote', 'origin', `refs/heads/${branch}`], repoDir, 15_000, spawnImpl);
      if (ls.ok && /^[0-9a-f]{40}/.test(ls.stdout)) {
        const remoteSha = ls.stdout.slice(0, 40);
        const local = runGitSync(['rev-parse', 'HEAD'], repoDir, 10_000, spawnImpl);
        push(
          'git-remote-reachable',
          true,
          `GitHub ${branch} 可达（remote=${remoteSha.slice(0, 12)}${local.ok ? `, local=${local.stdout.slice(0, 12)}${local.stdout === remoteSha ? ', 已一致' : ', 停服后需同步'}` : ''}）`,
        );
      } else {
        push('git-remote-reachable', false, `git ls-remote origin 失败（deploy key 或网络异常）：${(ls.stderr || ls.error || '超时').slice(0, 200)}`);
      }
    }
  }

  const editIds = listIds(env.KB_MARKET_EDIT_OPEN_IDS);
  const accessIds = listIds(env.KB_MARKET_ACCESS_OPEN_IDS);
  const invalidCount = [...editIds, ...accessIds].filter((id) => !OPEN_ID_RE.test(id)).length;
  push(
    'market-allowlist-format',
    invalidCount === 0,
    `编辑名单 ${editIds.length} 人、仅访问名单 ${accessIds.length} 人，格式非法 ${invalidCount} 个`,
  );

  const appId = String(env.FEISHU_APP_ID || '').trim();
  const appSecret = String(env.FEISHU_APP_SECRET || '').trim();
  const authNone = String(env.AUTH_MODE || '').toLowerCase() === 'none';
  if (!appId || !appSecret || authNone) {
    if (strict && !authNone) push('feishu-tenant-token', false, 'strict 模式要求配置 FEISHU_APP_ID 与 FEISHU_APP_SECRET');
    else push('feishu-tenant-token', true, '未提供飞书应用凭据或非飞书模式，跳过在线 token 预检', true);
  } else {
    const apiBase = String(env.FEISHU_API_BASE || 'https://open.feishu.cn').replace(/\/+$/, '');
    try {
      const tokenRes = await fetchImpl(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(8000),
      });
      const tokenJson = await tokenRes.json();
      if (!tokenRes.ok || tokenJson?.code !== 0 || !tokenJson?.tenant_access_token) {
        push('feishu-tenant-token', false, `飞书 tenant_access_token 获取失败（code=${tokenJson?.code ?? 'http ' + tokenRes.status}），请检查应用凭据`);
      } else {
        push('feishu-tenant-token', true, '飞书 tenant_access_token 获取成功');
        if (options.requireDepartmentScope || env.KB_MARKET_DEPARTMENT_PATH) {
          const candidate =
            listIds(env.ADMIN_FEISHU_IDS).find((id) => OPEN_ID_RE.test(id)) ||
            editIds.find((id) => OPEN_ID_RE.test(id)) ||
            accessIds.find((id) => OPEN_ID_RE.test(id));
          if (!candidate) {
            push('feishu-department-scope', false, '部门模式预检需要一个合法 ou_ 开头的账号做只读探测');
          } else {
            const userRes = await fetchImpl(`${apiBase}/open-apis/contact/v3/users/${encodeURIComponent(candidate)}`, {
              method: 'GET',
              headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` },
              signal: AbortSignal.timeout(8000),
            });
            const userJson = await userRes.json();
            const deptIds = userJson?.data?.user?.department_ids;
            if (!userRes.ok || userJson?.code !== 0 || !Array.isArray(deptIds) || deptIds.length === 0) {
              push(
                'feishu-department-scope',
                false,
                `飞书用户接口未返回 department_ids（code=${userJson?.code ?? 'http ' + userRes.status}）。需开通 contact:user.department:readonly、发布应用版本并扩大通讯录权限范围，否则上线会导致市场板块全员 403`,
              );
            } else {
              push('feishu-department-scope', true, `飞书部门字段 department_ids 可读取（${deptIds.length} 个部门）`);
            }
          }
        }
      }
    } catch (err) {
      push('feishu-tenant-token', false, `飞书 token 预检请求异常：${String(err?.message || err).slice(0, 160)}`);
    }
  }

  return { ok: checks.every((c) => c.ok !== false), checks };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const envIdx = argv.indexOf('--env-file');
  const pre = await runDeployPrecheck({
    env: process.env,
    envFile: envIdx >= 0 ? argv[envIdx + 1] : undefined,
    strict: argv.includes('--strict'),
    requireDepartmentScope: argv.includes('--require-department-scope'),
  });
  for (const c of pre.checks) {
    const tag = c.skipped ? 'SKIP' : c.ok ? 'OK' : 'FAIL';
    console.log(`[precheck] [${tag}] ${c.name}: ${c.detail}`);
  }
  process.exit(pre.ok ? 0 : 1);
}
