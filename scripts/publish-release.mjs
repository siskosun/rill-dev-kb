import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { buildDualVariantArtifacts, isReleaseDirValid } from './release-variants.mjs';
import { runDeployPrecheck } from './precheck-deploy.mjs';

function normalizeBasePath(raw) {
  const trimmed = String(raw ?? '/kb').trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

const args = process.argv.slice(2);
const repoDir = path.resolve(process.env.KB_REPO_DIR || '/opt/rill-dev-kb/repo');
const releasesDir = path.resolve(process.env.KB_RELEASES_DIR || path.join(repoDir, '..', 'releases'));
const currentLink = path.resolve(process.env.KB_CURRENT_LINK || path.join(repoDir, '..', 'current'));
const nodeBin = process.env.KB_NODE_BIN || process.execPath;
const basePath = normalizeBasePath(process.env.KB_BASE_PATH === undefined ? '/kb' : process.env.KB_BASE_PATH);
const keepReleases = Math.max(1, Number(process.env.KB_KEEP_RELEASES || 5) || 5);

function currentTarget() {
  try {
    return fs.realpathSync(currentLink);
  } catch {
    return '';
  }
}

function listReleases() {
  if (!fs.existsSync(releasesDir)) return [];
  return fs
    .readdirSync(releasesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
    .reverse();
}

function switchSymlinkAtomic(targetAbs) {
  const parent = path.dirname(currentLink);
  fs.mkdirSync(parent, { recursive: true });
  const tmpLink = path.join(parent, `.current-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.lstatSync(tmpLink);
    fs.unlinkSync(tmpLink);
  } catch {
    // 不存在
  }
  if (process.platform === 'win32') {
    fs.symlinkSync(targetAbs, tmpLink, 'junction');
    try {
      fs.lstatSync(currentLink);
      fs.unlinkSync(currentLink);
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
    fs.renameSync(tmpLink, currentLink);
  } else {
    fs.symlinkSync(targetAbs, tmpLink, 'dir');
    fs.renameSync(tmpLink, currentLink);
  }
}

function pruneOldReleases(keepName) {
  const curBase = currentTarget() ? path.basename(currentTarget()) : keepName;
  const candidates = listReleases().sort().reverse();
  const keepSet = new Set([curBase, keepName, 'initial', ...candidates.slice(0, keepReleases)]);
  for (const name of candidates) {
    if (keepSet.has(name) || !/^[a-zA-Z0-9_-]+$/.test(name)) continue;
    const abs = path.join(releasesDir, name);
    if (path.dirname(abs) !== releasesDir) continue;
    fs.rmSync(abs, { recursive: true, force: true });
  }
}

if (args.includes('--list')) {
  const cur = currentTarget();
  for (const name of listReleases()) {
    const abs = path.join(releasesDir, name);
    console.log(`${cur && path.resolve(cur) === path.resolve(abs) ? '*' : ' '} ${name}`);
  }
  process.exit(0);
}

const rbIdx = args.indexOf('--rollback-to');
if (rbIdx >= 0) {
  const name = String(args[rbIdx + 1] || '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(`非法 release 名称: ${name}`);
  }
  const targetAbs = path.resolve(releasesDir, name);
  if (path.dirname(targetAbs) !== releasesDir || !isReleaseDirValid(targetAbs)) {
    throw new Error(`目标 release 不存在或缺少 index.html: ${targetAbs}`);
  }
  switchSymlinkAtomic(targetAbs);
  console.log(`[publish-release] 已回滚 current -> ${targetAbs}（下次请求立即生效，无需重启进程）`);
  process.exit(0);
}

if (args.includes('--rollback-latest')) {
  const all = listReleases().filter((n) => n !== 'initial');
  const curBase = currentTarget() ? path.basename(currentTarget()) : '';
  const prev = all.find((n) => n !== curBase) || listReleases().find((n) => n !== curBase);
  if (!prev) throw new Error('没有可回退的历史 release');
  switchSymlinkAtomic(path.join(releasesDir, prev));
  console.log(`[publish-release] 已回滚到上一版本: ${prev}`);
  process.exit(0);
}

if (!args.includes('--skip-precheck') && process.env.KB_PUBLISH_SKIP_PRECHECK !== '1') {
  const pre = await runDeployPrecheck({ env: process.env, skipRemoteCheck: true });
  for (const c of pre.checks) {
    if (!c.skipped && !c.ok) console.error(`[publish-release] 发布前预检未通过（${c.name}）：${c.detail}`);
  }
  if (!pre.ok) {
    throw new Error('发布前预检未通过，已中止构建与切换（current 未改动）；确认风险后可显式加 --skip-precheck 跳过');
  }
  console.log('[publish-release] 发布前预检通过');
}

const execNode = (args, env, timeoutMs) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(nodeBin, args, {
      cwd: repoDir,
      env: { ...process.env, ...env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      process.stderr.write(s);
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, durationMs: Date.now() - started, stdout, stderr });
    });
  });

const stamp = `${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
const finalDir = path.join(releasesDir, stamp);
const stagingDir = path.join(releasesDir, `.staging-${stamp}`);
fs.mkdirSync(releasesDir, { recursive: true });
fs.rmSync(stagingDir, { recursive: true, force: true });

const dual = await buildDualVariantArtifacts(execNode, {
  repoDir,
  nodeBin,
  basePath,
  fullContentOnly: false,
  timeoutMs: Number(process.env.KB_BUILD_TIMEOUT_MS || 10 * 60 * 1000),
  stagingDir,
});
if (!dual.ok) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  throw new Error(`双视图构建失败（variant=${dual.failedVariant}），current 未切换，线上继续服务旧版本`);
}

fs.renameSync(stagingDir, finalDir);
switchSymlinkAtomic(finalDir);
pruneOldReleases(stamp);
console.log(`[publish-release] 已发布并原子切换 current -> ${finalDir}`);
