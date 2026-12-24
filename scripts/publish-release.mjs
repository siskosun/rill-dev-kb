import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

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
  if (path.dirname(targetAbs) !== releasesDir || !fs.existsSync(path.join(targetAbs, 'index.html'))) {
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

const outDirName = basePath ? 'doc_build_subpath' : 'doc_build';
const res = spawnSync(nodeBin, [path.join(repoDir, 'scripts', 'run-build.mjs')], {
  cwd: repoDir,
  env: {
    ...process.env,
    PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH || ''}`,
    KB_BASE: basePath || '/',
    RSPRESS_PERSISTENT_CACHE: 'false',
    NODE_OPTIONS: '--max-old-space-size=1024',
  },
  stdio: 'inherit',
  shell: false,
});
if (res.status !== 0) {
  throw new Error(`构建失败（退出码 ${res.status}），current 未切换，线上继续服务旧版本`);
}

const stamp = `${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
const finalDir = path.join(releasesDir, stamp);
const stagingDir = path.join(releasesDir, `.staging-${stamp}`);
fs.mkdirSync(releasesDir, { recursive: true });
fs.rmSync(stagingDir, { recursive: true, force: true });
fs.cpSync(path.join(repoDir, outDirName), stagingDir, { recursive: true });
fs.renameSync(stagingDir, finalDir);
switchSymlinkAtomic(finalDir);
pruneOldReleases(stamp);
console.log(`[publish-release] 已发布并原子切换 current -> ${finalDir}`);
