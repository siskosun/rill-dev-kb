import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  CB_MARKER_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  createAuthService,
  loadKbConfig,
  safeEqual,
} from './auth.mjs';
import { createAgentTokenStore } from './agent-tokens.mjs';
import { writeUploadedFileToRepo } from './upload-store.mjs';
import { validateSavePayloadForKb } from './validate-content.ts';
import { loadCatalog, planSavePayload, readPageForEditor, writeFileAtomic } from '../scripts/portal-store.ts';
import { importDirectoryToCatalog } from '../scripts/import-pages.ts';
import { createMarketAccessService } from './market-access.mjs';
import { buildDualVariantArtifacts, isReleaseDirValid, resolveVariantRootFromRelease } from '../scripts/release-variants.mjs';
import { filterCatalogForMarketVisibility, isMarketGroup, isMarketUrlPath } from '../theme/portal-shared.ts';

function escapeHtmlText(raw) {
  return String(raw || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildMarketForbiddenHtml({ reason, homeHref }) {
  const safeReason = escapeHtmlText(reason || '当前账号无访问权限');
  const safeHome = escapeHtmlText(homeHref || '/');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>无权访问 · 市场分析</title><style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f8fb;color:#1f2937;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box}.card{max-width:520px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px 32px;box-sizing:border-box;box-shadow:0 6px 24px rgba(15,23,42,.06)}h1{margin:0 0 14px;font-size:1.25rem}.code{color:#dc2626;font-weight:700;font-size:.85rem;margin-bottom:8px}p{margin:10px 0;line-height:1.7;color:#4b5563;font-size:.94rem}.team{color:#111827;font-weight:600}a.btn{display:inline-block;margin-top:18px;padding:8px 16px;border-radius:8px;background:#111827;color:#fff;text-decoration:none;font-size:.9rem}</style></head><body><main class="card"><div class="code">403 · 无访问权限</div><h1>市场分析板块</h1><p>本板块仅对<span class="team">指定授权飞书成员</span>开放（白名单授权制）。</p><p>${safeReason}</p><p>如需开通访问权限或编辑权限，请联系知识库负责人调整服务器环境文件中的授权名单。</p><a class="btn" href="${safeHome}">返回知识库首页</a></main></body></html>`;
}

const CSP_VALUE = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src 'self'",
  "child-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
  "form-action 'self' https://accounts.feishu.cn",
].join('; ');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function sendJson(res, status, body, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function sendText(res, status, text) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function applySecurityHeaders(res, publicOrigin) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP_VALUE);
  if (publicOrigin.startsWith('https://')) {
    res.setHeader('Strict-Transport-Security', 'max-age=86400');
  }
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error(`请求体超过 ${Math.floor(maxBytes / 1024)}KB 上限`), { statusCode: 413 }));
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('请求体不是合法的 JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(Object.assign(new Error(`文件超过大小上限（最大 ${Math.floor(maxBytes / 1024 / 1024)}MB）`), { statusCode: 413 }));
      req.resume();
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error(`文件超过大小上限（最大 ${Math.floor(maxBytes / 1024 / 1024)}MB）`), { statusCode: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(err));
  });
}

function decodeUploadFilename(req, url) {
  const headerVal = req.headers['x-rill-file-name'];
  let raw = (typeof headerVal === 'string' && headerVal) ? headerVal : String(url.searchParams.get('filename') || '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function runChild(command, args, { cwd, env, timeoutMs, maxBufferBytes = 4 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        code: -1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    let outLen = 0;
    let errLen = 0;
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能已退出
        }
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      const buf = Buffer.from(d);
      outLen += buf.length;
      if (outLen <= maxBufferBytes) outChunks.push(buf);
    });
    child.stderr.on('data', (d) => {
      const buf = Buffer.from(d);
      errLen += buf.length;
      if (errLen <= maxBufferBytes) errChunks.push(buf);
    });
    child.on('error', (err) => {
      errChunks.push(Buffer.from(String(err.message || err)));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? -2 : code === null ? -1 : code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });
  });
}

function tailText(text, maxChars = 6000) {
  const s = String(text || '').trim();
  return s.length > maxChars ? s.slice(s.length - maxChars) : s;
}

function sanitizeGitIdentityName(raw) {
  const s = String(raw || '')
    .replace(/[\r\n<>]/g, '')
    .trim()
    .slice(0, 50);
  return s || 'KB Editor';
}

function switchSymlinkAtomic(currentLink, targetAbs) {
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

function resolveCurrentReleaseDir(config) {
  try {
    const real = fs.realpathSync(config.currentLink);
    if (isReleaseDirValid(real)) return real;
  } catch {
    // current 不存在时尝试 initial
  }
  const initialDir = path.join(config.releasesDir, 'initial');
  if (isReleaseDirValid(initialDir)) return fs.realpathSync(initialDir);
  return null;
}

function pruneOldReleases(config, keepName) {
  const keepCount = Math.max(1, Number(config.keepReleases) || 5);
  let entries;
  try {
    entries = fs.readdirSync(config.releasesDir, { withFileTypes: true });
  } catch {
    return;
  }
  let currentBase = '';
  try {
    currentBase = path.basename(fs.realpathSync(config.currentLink));
  } catch {
    currentBase = keepName;
  }
  const candidates = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && /^[a-zA-Z0-9_-]+$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
  const keepSet = new Set([currentBase, keepName, ...candidates.slice(0, keepCount)]);
  for (const name of candidates) {
    if (keepSet.has(name) || name === 'initial') continue;
    const abs = path.join(config.releasesDir, name);
    if (path.dirname(abs) !== path.resolve(config.releasesDir)) continue;
    try {
      fs.rmSync(abs, { recursive: true, force: true });
    } catch (error) {
      console.warn('[rill-kb] 清理旧 release 失败:', name, error instanceof Error ? error.message : String(error));
    }
  }
}

function createFixedWindowLimiter(now) {
  const buckets = new Map();
  return function allow(key, max, windowMs) {
    const t = now();
    let b = buckets.get(key);
    if (!b || t >= b.resetAt) {
      b = { count: 0, resetAt: t + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (t >= v.resetAt) buckets.delete(k);
    }
    return b.count <= max;
  };
}

export function shouldUseContentBuild(savedResult, repoDir, enabled = true) {
  if (!enabled || !savedResult) return false;
  const kind = savedResult.kind;
  const file = savedResult.item && typeof savedResult.item.file === 'string' ? savedResult.item.file : '';
  const isPlainMdPage = kind === 'page' && file.endsWith('.md') && !file.startsWith('public/');
  const kindAllowed = kind === 'link' || isPlainMdPage;
  if (!kindAllowed) return false;
  const demosDir = path.join(repoDir, 'docs', 'public', 'demos');
  const apiDir = path.join(repoDir, 'docs', 'v1', 'api');
  try {
    if (!fs.statSync(demosDir).isDirectory() || fs.readdirSync(demosDir).length === 0) return false;
    if (!fs.statSync(apiDir).isDirectory() || fs.readdirSync(apiDir).length === 0) return false;
  } catch {
    return false;
  }
  return true;
}

export function createKbServer(options) {
  const config = options.config || loadKbConfig(process.env);
  const auth = options.auth || createAuthService(config, { fetchImpl: options.fetchImpl, now: options.now });
  const now = options.now || (() => Date.now());
  const rateAllow = createFixedWindowLimiter(now);
  const agentTokens = options.agentTokens || createAgentTokenStore({
    filePath: path.join(config.dataDir, 'agent-tokens.json'),
    adminFeishuIdsGetter: () => config.adminFeishuIds,
    now,
  });

  const marketAccess = options.marketAccess || createMarketAccessService({
    config,
    fetchImpl: options.fetchImpl || fetch,
    now,
  });

  const getBearerToken = (req) => {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  };

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(config.dataDir, 'logs'), { recursive: true, mode: 0o700 });

  let saveChain = Promise.resolve();
  let lastPublish = null;
  const gitSyncState = {
    pending: false,
    running: false,
    state: config.gitPush ? 'idle' : 'disabled',
    lastSyncAt: null,
    lastError: '',
    lastSyncedSha: '',
  };
  let gitSyncTimer = null;
  let gitReconcileTimer = null;
  let gitSyncFailures = 0;
  const stateFile = path.join(config.dataDir, 'publish-state.json');
  try {
    if (fs.existsSync(stateFile)) lastPublish = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    lastPublish = null;
  }

  const reconcileStateFile = path.join(config.dataDir, 'git-reconcile-state.json');
  const gitReconcileState = {
    lastFetchAt: '',
    lastReconcileAt: '',
    lastError: '',
    lastAction: '',
    backendRestartRecommended: false,
  };
  try {
    if (fs.existsSync(reconcileStateFile)) {
      const saved = JSON.parse(fs.readFileSync(reconcileStateFile, 'utf8'));
      for (const k of Object.keys(gitReconcileState)) {
        if (k in saved && k !== 'backendRestartRecommended') gitReconcileState[k] = saved[k];
      }
    }
  } catch {
    // 持久化同步状态损坏时从空状态重建，ahead/behind 仍实时从 git 读取
  }

  function saveGitReconcileState() {
    try {
      const tmp = `${reconcileStateFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify(gitReconcileState, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, reconcileStateFile);
    } catch {
      // 状态文件写失败不影响 Git 同步主流程
    }
  }

  const enqueueSave = (fn) => {
    const next = saveChain.then(fn, fn);
    saveChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function armGitSyncTimer(delayMs) {
    if (gitSyncTimer) clearTimeout(gitSyncTimer);
    gitSyncTimer = setTimeout(() => {
      gitSyncTimer = null;
      void enqueueReconcileRun('debounce');
    }, Math.max(0, delayMs));
    if (typeof gitSyncTimer.unref === 'function') gitSyncTimer.unref();
  }

  function scheduleGitSync() {
    if (!config.gitPush || !config.gitAutoCommit) return;
    gitSyncState.pending = true;
    if (gitSyncState.state !== 'running') gitSyncState.state = 'scheduled';
    armGitSyncTimer(config.gitSyncDebounceMs);
  }

  async function runGit(args, extraEnv = {}, opts = {}) {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    };
    const fullArgs = ['-c', `safe.directory=${config.repoDir}`, ...args];
    const res = await runChild(config.gitBin, fullArgs, {
      cwd: config.repoDir,
      env,
      timeoutMs: opts.timeoutMs || 45_000,
    });
    if (res.code !== 0) {
      throw new Error(`git ${args[0]} 失败（退出码 ${res.code}）：${tailText(res.stderr || res.stdout, 800)}`);
    }
    return res;
  }

  function gitIdentityFor(actorNameRaw) {
    const actorName = sanitizeGitIdentityName(actorNameRaw || 'KB Editor');
    return {
      GIT_AUTHOR_NAME: actorName,
      GIT_COMMITTER_NAME: actorName,
      GIT_AUTHOR_EMAIL: 'kb-editor@rill-dev-kb.local',
      GIT_COMMITTER_EMAIL: 'kb-editor@rill-dev-kb.local',
    };
  }

  function hasGitDir() {
    return fs.existsSync(path.join(config.repoDir, '.git'));
  }

  function hasUnfinishedGitState() {
    if (!hasGitDir()) return false;
    return ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'index.lock'].some((name) =>
      fs.existsSync(path.join(config.repoDir, '.git', name)),
    );
  }

  async function hasOriginRemote() {
    if (!hasGitDir()) return false;
    try {
      await runGit(['remote', 'get-url', 'origin'], { GIT_OPTIONAL_LOCKS: '0' }, { timeoutMs: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  async function listTrackedDirtyFiles() {
    const out = (await runGit(['status', '--porcelain', '--untracked-files=no'], { GIT_OPTIONAL_LOCKS: '0' }, { timeoutMs: 10_000 })).stdout;
    return out
      .split('\n')
      .map((s) => s.trimEnd())
      .filter(Boolean)
      .map((s) => s.slice(3).trim());
  }

  async function readAheadBehind(ref = `origin/${config.gitBranch || 'main'}`) {
    const out = (await runGit(['rev-list', '--left-right', '--count', `HEAD...${ref}`], { GIT_OPTIONAL_LOCKS: '0' }, { timeoutMs: 10_000 })).stdout.trim();
    const parts = out.split(/\s+/);
    return { ahead: Number(parts[0] || 0) || 0, behind: Number(parts[1] || 0) || 0 };
  }

  function isContentOnlyRepoPath(rel) {
    if (rel === 'portal/catalog.json' || rel === 'docs/v1/index.mdx') return true;
    if (!rel.startsWith('docs/v1/') || rel.startsWith('docs/v1/api/')) return false;
    return rel.endsWith('.md') || rel.endsWith('/_meta.json');
  }

  function contentOnlyEnabled() {
    return shouldUseContentBuild(
      { kind: 'page', item: { file: 'guide/_probe.md' } },
      config.repoDir,
      config.fastContentBuild,
    );
  }

  function canReconcileGit() {
    return Boolean(config.gitPush && config.gitAutoCommit && hasGitDir());
  }

  async function runReconcileOnce() {
    if (!canReconcileGit()) return { ok: true, skipped: true, headSha: '' };
    const branch = config.gitBranch || 'main';
    if (hasUnfinishedGitState()) {
      return { ok: false, error: '仓库存在未完成的 rebase / merge 或 index.lock，已跳过自动 Git 同步，需人工检查（不会 reset 工作区）' };
    }
    const dirtyBefore = await listTrackedDirtyFiles();
    if (dirtyBefore.length > 0) {
      return { ok: false, error: `工作区存在未提交改动，已跳过自动拉取以免覆盖：${dirtyBefore.slice(0, 5).join(', ')}` };
    }

    await runGit(['fetch', 'origin', branch], {}, { timeoutMs: config.gitFetchTimeoutMs });
    gitReconcileState.lastFetchAt = new Date().toISOString();

    const originRef = `origin/${branch}`;
    const oldHead = (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' })).stdout.trim();
    let ab = await readAheadBehind(originRef);
    let lastAction = 'none';

    if (ab.behind > 0) {
      try {
        if (ab.ahead === 0) {
          await runGit(['pull', '--ff-only', 'origin', branch], {}, { timeoutMs: 60_000 });
          lastAction = 'ff-pull';
        } else {
          await runGit(['pull', '--rebase', 'origin', branch], gitIdentityFor('Rill KB Web Editor'), { timeoutMs: 60_000 });
          lastAction = 'rebase-pull';
        }
      } catch (pullErr) {
        await runGit(['rebase', '--abort'], gitIdentityFor('Rill KB Web Editor')).catch(() => {});
        throw new Error(`同步远端基线失败（已回滚 rebase、保留本地网页提交，绝不 reset --hard）：${pullErr instanceof Error ? pullErr.message : String(pullErr)}`);
      }
    }

    let abAfterPull = await readAheadBehind(originRef);
    if (abAfterPull.ahead > 0 && abAfterPull.behind === 0) {
      try {
        await runGit(['push', 'origin', branch], {}, { timeoutMs: 60_000 });
        lastAction = lastAction === 'none' ? 'push' : `${lastAction}+push`;
      } catch {
        try {
          await runGit(['pull', '--rebase', 'origin', branch], gitIdentityFor('Rill KB Web Editor'), { timeoutMs: 60_000 });
          await runGit(['push', 'origin', branch], {}, { timeoutMs: 60_000 });
          lastAction = lastAction === 'none' ? 'rebase-push' : `${lastAction}+rebase-push`;
        } catch (retryErr) {
          await runGit(['rebase', '--abort'], gitIdentityFor('Rill KB Web Editor')).catch(() => {});
          throw new Error(`推送本地提交到 GitHub 失败（保留本地提交，后台将继续重试）：${retryErr instanceof Error ? retryErr.message : String(retryErr)}`);
        }
      }
    }

    const finalHead = (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' })).stdout.trim();
    ab = await readAheadBehind(originRef);
    if (ab.behind > 0 || ab.ahead > 0) {
      gitReconcileState.lastAction = lastAction;
      gitReconcileState.lastReconcileAt = new Date().toISOString();
      saveGitReconcileState();
      return {
        ok: false,
        error: `Git 同步后仍未与远端对齐（本地领先 ${ab.ahead}、落后 ${ab.behind}），后台将继续周期重试`,
      };
    }

    let publishedRelease = '';
    if (config.autoBuild && (finalHead !== oldHead || !lastPublish || lastPublish.gitCommitSha !== finalHead)) {
      let changedPaths = [];
      const diffBase = finalHead !== oldHead ? oldHead : lastPublish?.gitCommitSha || '';
      if (diffBase && diffBase !== finalHead) {
        try {
          const diffOut = (await runGit(['diff', '--name-only', diffBase, finalHead], { GIT_OPTIONAL_LOCKS: '0' })).stdout;
          changedPaths = diffOut.split('\n').map((s) => s.trim()).filter(Boolean);
        } catch {
          changedPaths = [];
        }
      }
      if (changedPaths.some((p) => p.startsWith('server/') || p === 'package.json' || p === 'package-lock.json')) {
        gitReconcileState.backendRestartRecommended = true;
      }
      const fullContentOnly = changedPaths.length > 0 && changedPaths.every(isContentOnlyRepoPath) && contentOnlyEnabled();
      const buildMode = fullContentOnly ? 'content-only' : 'full';
      const built = await runDualBuildAndSwitch({
        fullContentOnly,
        buildMode,
        session: { name: 'git-reconcile' },
        gitCommitSha: finalHead,
      });
      if (!built.ok) {
        gitReconcileState.lastError = `Git 已同步到 ${finalHead.slice(0, 8)}，但双视图构建未通过（${built.failedVariant}），线上继续展示上一 release`;
        saveGitReconcileState();
        return { ok: false, error: gitReconcileState.lastError };
      }
      publishedRelease = built.releaseName;
      lastAction = lastAction === 'none' ? 'publish' : `${lastAction}+publish`;
    }

    gitReconcileState.lastReconcileAt = new Date().toISOString();
    gitReconcileState.lastError = '';
    gitReconcileState.lastAction = lastAction;
    saveGitReconcileState();
    return { ok: true, headSha: finalHead, release: publishedRelease, action: lastAction };
  }

  function enqueueReconcileRun(source = 'manual') {
    if (gitSyncState.running) {
      gitSyncState.pending = true;
      return Promise.resolve({ ok: true, skipped: true });
    }
    if (gitSyncTimer) {
      clearTimeout(gitSyncTimer);
      gitSyncTimer = null;
    }
    gitSyncState.running = true;
    gitSyncState.pending = false;
    gitSyncState.state = 'running';
    return enqueueSave(runReconcileOnce)
      .then((res) => {
        gitSyncState.lastSyncAt = new Date().toISOString();
        if (res.skipped) {
          gitSyncState.state = config.gitPush ? 'idle' : 'disabled';
          return res;
        }
        if (res.ok) {
          gitSyncFailures = 0;
          gitSyncState.state = 'ok';
          gitSyncState.lastError = '';
          gitSyncState.lastSyncedSha = res.headSha || '';
        } else {
          gitSyncFailures += 1;
          gitSyncState.state = 'error';
          gitSyncState.lastError = String(res.error || 'Git 后台同步失败').slice(0, 400);
          gitReconcileState.lastError = gitSyncState.lastError;
          gitReconcileState.lastReconcileAt = new Date().toISOString();
          saveGitReconcileState();
          if (source !== 'interval' && gitSyncFailures <= 3) {
            gitSyncState.pending = true;
            armGitSyncTimer(Math.min(120000, 15000 * gitSyncFailures));
          }
        }
        return res;
      })
      .catch((err) => {
        const msg = String(err?.message || err).slice(0, 400);
        gitSyncFailures += 1;
        gitSyncState.lastSyncAt = new Date().toISOString();
        gitSyncState.state = 'error';
        gitSyncState.lastError = msg;
        gitReconcileState.lastError = msg;
        gitReconcileState.lastReconcileAt = new Date().toISOString();
        saveGitReconcileState();
        if (source !== 'interval' && gitSyncFailures <= 3) {
          gitSyncState.pending = true;
          armGitSyncTimer(Math.min(120000, 15000 * gitSyncFailures));
        }
        return { ok: false, error: msg };
      })
      .finally(() => {
        gitSyncState.running = false;
        if (gitSyncState.pending && !gitSyncTimer) {
          gitSyncState.pending = false;
          armGitSyncTimer(config.gitSyncDebounceMs);
        }
      });
  }

  function triggerReconcile() {
    return enqueueReconcileRun('manual');
  }

  if (config.gitPush && config.gitAutoCommit && config.gitReconcileIntervalMs > 0) {
    gitReconcileTimer = setInterval(() => {
      void enqueueReconcileRun('interval');
    }, config.gitReconcileIntervalMs);
    if (typeof gitReconcileTimer.unref === 'function') gitReconcileTimer.unref();
  }

  async function ensureSaveBaseFresh() {
    if (!config.saveBaseCheck || !config.gitAutoCommit || !hasGitDir()) return null;
    if (!(await hasOriginRemote())) return null;
    const branch = config.gitBranch || 'main';

    const reject = (httpStatus, code, error, extra = {}) => ({
      httpStatus,
      body: {
        ok: false,
        code,
        error,
        savedToGit: false,
        gitCommitted: false,
        gitPushed: false,
        published: false,
        ...extra,
      },
    });

    if (hasUnfinishedGitState()) {
      return reject(409, 'repo_busy', '仓库存在未完成的 rebase / merge 或 Git 锁文件，本次未写入任何文件，请联系运维处理');
    }

    try {
      await runGit(['fetch', 'origin', branch], {}, { timeoutMs: config.gitFetchTimeoutMs });
      gitReconcileState.lastFetchAt = new Date().toISOString();
      saveGitReconcileState();
    } catch (fetchErr) {
      return reject(
        503,
        'base_check_unavailable',
        `无法连接 GitHub 核对最新基线（git fetch 失败），本次未写入任何文件，请稍后重试：${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)}`,
      );
    }

    const dirty = await listTrackedDirtyFiles();
    if (dirty.length > 0) {
      return reject(409, 'worktree_dirty', `仓库工作区存在未提交改动（${dirty.slice(0, 5).join(', ')}），为避免混入其他修改本次未写入，请联系运维处理`);
    }

    let ab = await readAheadBehind(`origin/${branch}`);
    const baseInfo = { ahead: ab.ahead, behind: ab.behind, branch };
    if (ab.behind > 0 && ab.ahead > 0) {
      void triggerReconcile();
      return reject(
        409,
        'base_diverged',
        `服务器本地提交与 GitHub ${branch} 分叉（本地领先 ${ab.ahead}、落后 ${ab.behind}），本次未写入文件；已触发后台同步收敛，请稍后重试或联系运维`,
        { base: baseInfo },
      );
    }

    if (ab.behind > 0 && ab.ahead === 0) {
      try {
        await runGit(['pull', '--ff-only', 'origin', branch], {}, { timeoutMs: 60_000 });
      } catch (pullErr) {
        return reject(
          409,
          'base_sync_failed',
          `快进同步 GitHub 最新基线失败（未执行合并或 rebase，本次未写入页面）：${pullErr instanceof Error ? pullErr.message : String(pullErr)}`,
          { base: baseInfo },
        );
      }
      ab = await readAheadBehind(`origin/${branch}`);
      baseInfo.ahead = ab.ahead;
      baseInfo.behind = ab.behind;
      baseInfo.fastForwarded = true;
    }

    return null;
  }

  async function collectGitRepoStatus() {
    const base = {
      enabled: canReconcileGit(),
      hasGitDir: hasGitDir(),
      ahead: 0,
      behind: 0,
      headSha: '',
      originSha: '',
      clean: true,
      dirtyTracked: [],
      unfinishedGitState: hasUnfinishedGitState(),
      lastFetchAt: gitReconcileState.lastFetchAt,
      lastReconcileAt: gitReconcileState.lastReconcileAt,
      reconcileError: gitReconcileState.lastError || '',
      reconcileAction: gitReconcileState.lastAction || '',
      backendRestartRecommended: Boolean(gitReconcileState.backendRestartRecommended),
    };
    if (!hasGitDir()) return base;
    try {
      base.headSha = (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' }, { timeoutMs: 5_000 })).stdout.trim();
      try {
        base.originSha = (await runGit(['rev-parse', `origin/${config.gitBranch || 'main'}`], { GIT_OPTIONAL_LOCKS: '0' }, { timeoutMs: 5_000 })).stdout.trim();
      } catch {
        base.originSha = '';
      }
      if (base.originSha) {
        const ab = await readAheadBehind(`origin/${config.gitBranch || 'main'}`);
        base.ahead = ab.ahead;
        base.behind = ab.behind;
      }
      base.dirtyTracked = (await listTrackedDirtyFiles()).slice(0, 20);
      base.clean = base.dirtyTracked.length === 0;
    } catch (err) {
      base.reconcileError = base.reconcileError || `读取 Git 状态失败：${String(err?.message || err).slice(0, 200)}`;
    }
    return base;
  }

  async function commitAndPushUploadedFile(repoRelPath, displayName, actorNameRaw) {
    const actorName = sanitizeGitIdentityName(actorNameRaw || 'KB Admin');
    const gitIdentity = {
      GIT_AUTHOR_NAME: actorName,
      GIT_COMMITTER_NAME: actorName,
      GIT_AUTHOR_EMAIL: 'kb-editor@rill-dev-kb.local',
      GIT_COMMITTER_EMAIL: 'kb-editor@rill-dev-kb.local',
    };
    const warnings = [];
    const gitInfo = { committed: false, commitSha: '', pushed: false };
    if (!config.gitAutoCommit || !fs.existsSync(path.join(config.repoDir, '.git'))) {
      return { ...gitInfo, warnings };
    }
    await runGit(['add', '--', repoRelPath], gitIdentity);
    const staged = (await runGit(['diff', '--cached', '--name-only', '--', repoRelPath], gitIdentity)).stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (staged.length > 0) {
      const msg = `docs(kb): upload attachment "${displayName.replace(/[\r\n"]/g, ' ').slice(0, 40)}" by ${actorName}`;
      await runGit(['-c', `user.name=${actorName}`, '-c', 'user.email=kb-editor@rill-dev-kb.local', 'commit', '-m', msg], gitIdentity);
      gitInfo.committed = true;
      gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
    } else {
      gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
    }
    if (config.gitPush && gitInfo.committed) {
      scheduleGitSync();
    }
    return { ...gitInfo, warnings };
  }

  const handleAttachmentUpload = async (req, res, url, actorName, viaLabel) => {
    try {
      const rawName = decodeUploadFilename(req, url);
      if (!rawName) {
        sendJson(res, 400, { ok: false, error: '请通过 ?filename= 或 X-Rill-File-Name 请求头提供文件名' });
        return;
      }
      const data = await readRawBody(req, config.maxUploadBytes);
      const outcome = await enqueueSave(async () => {
        const uploaded = writeUploadedFileToRepo({
          repoDir: config.repoDir,
          rawFileName: rawName,
          data,
          maxBytes: config.maxUploadBytes,
        });
        const gitRes = await commitAndPushUploadedFile(uploaded.repoRelPath, uploaded.fileName, actorName);
        return { uploaded, gitRes };
      });
      const baseNoSlash = config.basePath || '';
      const publicUrl = `${config.publicOrigin}${baseNoSlash}${outcome.uploaded.relUrl}`;
      const { gitRes, uploaded } = outcome;
      sendJson(res, 200, {
        ok: true,
        via: viaLabel,
        attachment: {
          ...uploaded,
          publicUrl,
        },
        gitCommitted: gitRes.committed,
        gitPushed: gitRes.pushed,
        warnings: gitRes.warnings,
        message: `附件已写入仓库${gitRes.committed ? '并在本地提交 Git' : ''}${config.gitPush ? '（GitHub 后台自动同步）' : ''}。将 markdownSnippet 加入正文后调用保存接口，会随页面一次构建发布上线。`,
      });
    } catch (error) {
      sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };

  function catalogTouchesMarket(catalog, { groupId, dir, slug, newGroupDir }) {
    if (newGroupDir && String(newGroupDir).trim() === 'market') return true;
    for (const g of catalog.groups) {
      const matchById = groupId && (g.id === groupId || g.title === groupId);
      const matchByDir = dir && g.dir && g.dir === String(dir).replace(/^\/+|\/+$/g, '');
      if ((matchById || matchByDir) && isMarketGroup(g)) return true;
    }
    if (slug) {
      for (const g of catalog.groups) {
        for (const item of g.items) {
          if (item.type === 'page' && item.slug === slug) {
            if (isMarketGroup(g) || item.file.startsWith('market/') || item.route === '/market' || item.route.startsWith('/market/')) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  function hasMarketEditRight(openId, client = null) {
    if (!marketAccess.canEdit(openId || '')) return false;
    if (config.authMode !== 'feishu') return true;
    if (client) return Boolean(client.canWrite);
    return true;
  }

  async function requireMarketEditPermission(openId, client = null) {
    if (config.authMode !== 'feishu') return;
    const mk = await marketAccess.check(openId || '');
    if (!mk.canEdit) {
      const msg = mk.allowed
        ? '你仅有市场分析板块的访问权限，没有编辑权限'
        : (mk.reason || '无市场分析板块访问权限');
      throw Object.assign(new Error(msg), { statusCode: 403 });
    }
    if (client && !client.canWrite) {
      throw Object.assign(new Error('当前网络或设备不允许编辑，请在受管电脑与内网环境操作'), { statusCode: 403 });
    }
  }

  async function assertPayloadMarketAllowed(payload, openId, client = null) {
    if (config.authMode !== 'feishu') return;
    const catalog = loadCatalog(config.repoDir);
    const groupId = payload?.groupId ? String(payload.groupId) : '';
    const slug = payload?.slug ? String(payload.slug) : '';
    const touchesMarket = catalogTouchesMarket(catalog, {
      groupId,
      slug,
      newGroupDir: payload?.newGroup && typeof payload.newGroup.dir === 'string' ? payload.newGroup.dir : '',
    });

    const isSiteAdmin = client ? Boolean(client.isAdmin) : true;
    if (isSiteAdmin) {
      if (touchesMarket) await requireMarketEditPermission(openId, client);
      return;
    }

    // 非全站管理员（仅持有市场编辑授权的账号，如李翠贤、赵钰）：
    // 仅允许保存市场分组内的普通页面，禁止外链写入、新建分组或与非市场分组互相搬动页面。
    if (!hasMarketEditRight(openId, client)) {
      throw Object.assign(new Error('当前账号没有市场分析板块编辑权限'), { statusCode: 403 });
    }
    const targetGroup = catalog.groups.find((g) => g.id === groupId || g.title === groupId);
    let existingOwner = null;
    if (slug) {
      for (const g of catalog.groups) {
        if (g.items.some((i) => i.type === 'page' && i.slug === slug)) {
          existingOwner = g;
          break;
        }
      }
    }
    const okShape =
      payload?.kind === 'page' &&
      !payload?.newGroup &&
      Boolean(targetGroup && isMarketGroup(targetGroup)) &&
      (!existingOwner || isMarketGroup(existingOwner));
    if (!okShape) {
      throw Object.assign(new Error('当前账号仅授权编辑市场分析板块的页面，不能修改其它分组内容或跨组移动页面'), { statusCode: 403 });
    }
  }

  async function runDualBuildAndSwitch({ fullContentOnly, buildMode, session, gitCommitSha }) {
    const execNode = (args, env, timeoutMs) =>
      runChild(config.nodeBin, args, {
        cwd: config.repoDir,
        env: { ...process.env, ...env },
        timeoutMs,
      });
    const stamp = `${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    const stagingDir = path.join(config.releasesDir, `.staging-${stamp}`);
    const finalReleaseDir = path.join(config.releasesDir, stamp);
    fs.mkdirSync(config.releasesDir, { recursive: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });

    const buildArtifacts = options.buildDualVariantArtifacts || buildDualVariantArtifacts;
    const dual = await buildArtifacts(execNode, {
      repoDir: config.repoDir,
      nodeBin: config.nodeBin,
      basePath: config.basePath || '/',
      fullContentOnly,
      timeoutMs: config.buildTimeoutMs,
      stagingDir,
    });
    const logStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(config.dataDir, 'logs', `build-${logStamp}.log`);
    const logText = dual.results
      .map((r) => `$ build variant=${r.variant} (code=${r.code}, ${r.durationMs}ms)\n${r.stdout}\n--- STDERR ---\n${r.stderr}\n`)
      .join('\n');
    try {
      fs.writeFileSync(logFile, logText, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 日志写失败不影响结果判断
    }

    if (!dual.ok) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      const failedRes = dual.results[dual.results.length - 1] || { stdout: '', stderr: '' };
      return {
        ok: false,
        buildMode,
        buildDurationMs: dual.durationMs,
        releaseName: '',
        failedVariant: dual.failedVariant,
        logTail: tailText(`${failedRes.stderr}\n${failedRes.stdout}`, 5000),
        logName: path.basename(logFile),
      };
    }

    fs.renameSync(stagingDir, finalReleaseDir);
    switchSymlinkAtomic(config.currentLink, finalReleaseDir);
    pruneOldReleases(config, stamp);

    lastPublish = {
      release: stamp,
      at: new Date().toISOString(),
      by: session?.name || 'Agent',
      gitCommitSha,
      gitPushed: false,
      buildMode,
      buildDurationMs: dual.durationMs,
    };
    try {
      fs.writeFileSync(stateFile, JSON.stringify(lastPublish, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 忽略状态文件写入失败
    }
    return {
      ok: true,
      buildMode,
      buildDurationMs: dual.durationMs,
      releaseName: stamp,
      failedVariant: '',
      logTail: '',
      logName: path.basename(logFile),
    };
  }

  async function performSave(payload, session, client = null) {
    await assertPayloadMarketAllowed(payload, session?.openId, client);
    const baseReject = await ensureSaveBaseFresh();
    if (baseReject) return baseReject;

    const plan = planSavePayload(payload, config.repoDir);
    const warnings = [];
    const gitInfo = { committed: false, commitSha: '', pushed: false };
    const hasGit = hasGitDir();
    const canGitCommit = Boolean(config.gitAutoCommit && hasGit);

    if (plan.noop) {
      gitInfo.commitSha = hasGit ? (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' })).stdout.trim() : '';
      let publishedNow = Boolean(config.autoBuild && lastPublish?.release && lastPublish.gitCommitSha === gitInfo.commitSha);
      let releaseName = lastPublish?.release || '';
      let buildMode = 'none';
      let buildDurationMs = 0;
      if (config.autoBuild && (!lastPublish || lastPublish.gitCommitSha !== gitInfo.commitSha)) {
        buildMode = contentOnlyEnabled() ? 'content-only' : 'full';
        const built = await runDualBuildAndSwitch({
          fullContentOnly: buildMode === 'content-only',
          buildMode,
          session: session || { name: 'noop-sync' },
          gitCommitSha: gitInfo.commitSha,
        });
        buildDurationMs = built.buildDurationMs;
        releaseName = built.releaseName;
        if (!built.ok) {
          return {
            httpStatus: 500,
            body: {
              ok: false,
              noop: true,
              savedToGit: false,
              gitCommitted: false,
              gitPushed: false,
              published: false,
              buildMode,
              item: plan.item,
              route: plan.route,
              catalog: plan.catalog,
              error: `内容无变化，但补齐当前基线的${built.failedVariant === 'public' ? '公开视图' : '完整视图'}构建未通过，线上仍显示上一版本`,
              buildLogTail: built.logTail,
              buildLogName: built.logName,
            },
          };
        }
        publishedNow = true;
      }
      if (config.gitPush && canGitCommit) scheduleGitSync();
      return {
        httpStatus: 200,
        body: {
          ok: true,
          kind: plan.kind,
          noop: true,
          item: plan.item,
          route: plan.route,
          fileStructureChanged: false,
          writtenFiles: plan.writtenFiles,
          catalog: plan.catalog,
          savedToGit: canGitCommit,
          gitCommitted: false,
          gitCommitSha: gitInfo.commitSha,
          gitPushed: false,
          gitPushScheduled: Boolean(config.gitPush && canGitCommit),
          published: publishedNow,
          buildMode,
          release: releaseName,
          buildDurationMs,
          warnings,
          message: publishedNow
            ? '内容未发生变化，已幂等忽略重复保存（未产生新提交，线上已是最新）'
            : '内容未发生变化，已跳过重复提交（当前未开启自动构建发布）',
        },
      };
    }

    for (const f of plan.files) {
      writeFileAtomic(path.join(config.repoDir, f.path), f.content);
    }
    for (const rel of plan.removedFiles) {
      fs.rmSync(path.join(config.repoDir, rel), { force: true });
    }
    const saved = {
      ok: true,
      kind: plan.kind,
      item: plan.item,
      route: plan.route,
      fileStructureChanged: plan.fileStructureChanged,
      writtenFiles: plan.writtenFiles,
      catalog: plan.catalog,
    };

    if (canGitCommit) {
      const gitIdentity = gitIdentityFor(session?.name || 'Agent');
      const addPaths = [...new Set([...plan.writtenFiles, ...plan.removedFiles])];
      await runGit(['add', '-A', '--', ...addPaths], gitIdentity);
      const staged = (await runGit(['diff', '--cached', '--name-only', '--', ...addPaths], gitIdentity)).stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const disallowed = staged.filter(
        (p) =>
          !(
            p.startsWith('portal/') ||
            (p.startsWith('docs/') &&
              !p.startsWith('docs/v1/api/') &&
              !p.startsWith('docs/v2/api/') &&
              (!p.startsWith('docs/public/') || p.startsWith('docs/public/attachments/')))
          ),
      );
      if (disallowed.length) {
        await runGit(['reset', '-q', '--', ...disallowed], gitIdentity).catch(() => {});
        throw new Error(`安全检查拒绝提交非知识源文件: ${disallowed.join(', ')}`);
      }
      if (staged.length > 0) {
        const actorName = gitIdentity.GIT_AUTHOR_NAME;
        const safeTitle = String(saved.item?.title || '').replace(/[\r\n"]/g, ' ').slice(0, 40);
        const msg = `docs(kb): ${saved.kind} "${safeTitle}" via web by ${actorName}`;
        await runGit(['-c', `user.name=${actorName}`, '-c', 'user.email=kb-editor@rill-dev-kb.local', 'commit', '-m', msg], gitIdentity);
        gitInfo.committed = true;
      }
      gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' })).stdout.trim();
    } else if (config.gitAutoCommit && !hasGit) {
      warnings.push('仓库目录尚无 .git，已写入源文件但未执行 git commit');
    }

    let releaseName = '';
    let buildDurationMs = 0;
    let buildMode = 'none';
    if (config.autoBuild) {
      const fullContentOnly = shouldUseContentBuild(saved, config.repoDir, config.fastContentBuild);
      buildMode = fullContentOnly ? 'content-only' : 'full';
      const built = await runDualBuildAndSwitch({
        fullContentOnly,
        buildMode,
        session,
        gitCommitSha: gitInfo.commitSha,
      });
      buildDurationMs = built.buildDurationMs;
      releaseName = built.releaseName;
      if (!built.ok) {
        return {
          httpStatus: 500,
          body: {
            ok: false,
            savedToGit: true,
            gitCommitted: gitInfo.committed,
            gitPushed: gitInfo.pushed,
            published: false,
            buildMode,
            item: saved.item,
            route: saved.route,
            writtenFiles: saved.writtenFiles,
            catalog: saved.catalog,
            warnings,
            error: `源文件已写入仓库${gitInfo.committed ? '并提交 Git' : ''}，但${built.failedVariant === 'public' ? '公开视图' : '完整视图'}构建未通过，线上仍显示上一版本。`,
            buildLogTail: built.logTail,
            buildLogName: built.logName,
          },
        };
      }
    }

    if (config.gitPush && config.gitAutoCommit) scheduleGitSync();

    const secs = (buildDurationMs / 1000).toFixed(1);
    const publishText = config.autoBuild
      ? `已自动构建并发布上线（${buildMode === 'content-only' ? '内容快速构建' : '完整构建'} ${secs} 秒，release ${releaseName}，无需重启服务）`
      : '已写入源文件（当前配置未开启自动构建发布）';
    const gitText = gitInfo.committed
      ? config.gitPush
        ? '，本地 Git 已提交（GitHub 后台自动同步中，无需等待）'
        : '，本地 Git 已提交'
      : '';
    return {
      httpStatus: 200,
      body: {
        ok: true,
        ...saved,
        savedToGit: true,
        gitCommitted: gitInfo.committed,
        gitCommitSha: gitInfo.commitSha,
        gitPushed: gitInfo.pushed,
        gitPushScheduled: Boolean(config.gitPush && config.gitAutoCommit),
        published: config.autoBuild,
        buildMode,
        release: releaseName,
        buildDurationMs,
        warnings,
        message: `保存成功${gitText}。${publishText}。`,
      },
    };
  }

  async function performImport(input, session) {
    const groupId = typeof input.groupId === 'string' ? input.groupId.trim() : '';
    const dir = typeof input.dir === 'string' ? input.dir.trim() : '';
    if (!groupId && !dir) {
      return {
        httpStatus: 400,
        body: { ok: false, error: '请提供 groupId（分组 id 或名称）或 dir（分组目录路径，如 venus、market 或 market/cognition）', imported: [], skipped: [] },
      };
    }
    if (config.authMode === 'feishu') {
      const catNow = loadCatalog(config.repoDir);
      if (catalogTouchesMarket(catNow, { groupId, dir })) {
        const mk = await marketAccess.check(session?.openId || '');
        if (!mk.canEdit) {
          const msg = mk.allowed ? '你仅有市场分析板块的访问权限，没有导入/编辑权限' : mk.reason;
          return {
            httpStatus: 403,
            body: { ok: false, error: msg, imported: [], skipped: [], published: false, gitCommitted: false },
          };
        }
      }
    }
    const partial = input.partial === true;
    const dryRun = input.dryRun === true;
    const actorName = sanitizeGitIdentityName(session?.name || 'Agent');
    if (!dryRun) {
      const baseReject = await ensureSaveBaseFresh();
      if (baseReject) {
        return {
          httpStatus: baseReject.httpStatus,
          body: { ...baseReject.body, imported: [], skipped: [], importedCount: 0, skippedCount: 0 },
        };
      }
    }
    const result = importDirectoryToCatalog({
      root: config.repoDir,
      groupId: groupId || undefined,
      dir: dir || undefined,
      partial,
      dryRun,
    });
    const baseBody = {
      ok: result.ok,
      dryRun,
      partial,
      groupId: result.groupId,
      dir: result.dir,
      imported: result.imported,
      skipped: result.skipped,
      importedCount: result.imported.length,
      skippedCount: result.skipped.length,
      message: result.message,
    };
    if (!result.ok) {
      return {
        httpStatus: 400,
        body: {
          ...baseBody,
          published: false,
          gitCommitted: false,
          gitPushed: false,
          errors: result.errors,
          error: result.errors[0] || result.message,
        },
      };
    }
    if (dryRun || result.noop || result.imported.length === 0) {
      return {
        httpStatus: 200,
        body: {
          ...baseBody,
          noop: Boolean(result.noop),
          published: false,
          buildMode: 'none',
          gitCommitted: false,
          gitPushed: false,
        },
      };
    }

    const warnings = [];
    const gitInfo = { committed: false, commitSha: '', pushed: false };
    const hasGit = hasGitDir();
    if (config.gitAutoCommit && hasGit) {
      const gitIdentity = gitIdentityFor(actorName);
      const importPaths = [
        ...new Set([
          ...(Array.isArray(result.writtenFiles) ? result.writtenFiles : []),
          ...result.imported.map((it) => (it.file.startsWith('docs/') ? it.file : `docs/v1/${it.file}`)),
        ]),
      ];
      await runGit(['add', '-A', '--', ...importPaths], gitIdentity);
      const staged = (await runGit(['diff', '--cached', '--name-only', '--', ...importPaths], gitIdentity)).stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const disallowed = staged.filter(
        (p) =>
          !(
            p.startsWith('portal/') ||
            (p.startsWith('docs/') &&
              !p.startsWith('docs/v1/api/') &&
              !p.startsWith('docs/v2/api/') &&
              (!p.startsWith('docs/public/') || p.startsWith('docs/public/attachments/')))
          ),
      );
      if (disallowed.length) {
        await runGit(['reset', '-q', '--', ...disallowed], gitIdentity).catch(() => {});
        throw new Error(`安全检查拒绝提交非知识源文件: ${disallowed.join(', ')}`);
      }
      if (staged.length > 0) {
        const msg = `docs(kb): import ${result.imported.length} pages into ${result.groupId} via ${actorName}`;
        await runGit(['-c', `user.name=${actorName}`, '-c', 'user.email=kb-editor@rill-dev-kb.local', 'commit', '-m', msg], gitIdentity);
        gitInfo.committed = true;
      }
      gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], { GIT_OPTIONAL_LOCKS: '0' })).stdout.trim();
    } else if (config.gitAutoCommit && !hasGit) {
      warnings.push('仓库目录尚无 .git，已写入源文件但未执行 git commit');
    }

    let releaseName = '';
    let buildDurationMs = 0;
    let buildMode = 'none';
    if (config.autoBuild) {
      const allPlainMd = result.imported.every((item) => item.file.endsWith('.md'));
      const probe = { kind: 'page', item: { file: result.imported[0].file } };
      const fullContentOnly = Boolean(allPlainMd && shouldUseContentBuild(probe, config.repoDir, config.fastContentBuild));
      buildMode = fullContentOnly ? 'content-only' : 'full';
      const built = await runDualBuildAndSwitch({
        fullContentOnly,
        buildMode,
        session,
        gitCommitSha: gitInfo.commitSha,
      });
      buildDurationMs = built.buildDurationMs;
      releaseName = built.releaseName;
      if (!built.ok) {
        if (config.gitPush && config.gitAutoCommit) scheduleGitSync();
        return {
          httpStatus: 500,
          body: {
            ...baseBody,
            savedToGit: true,
            gitCommitted: gitInfo.committed,
            gitCommitSha: gitInfo.commitSha,
            gitPushed: gitInfo.pushed,
            gitPushScheduled: Boolean(config.gitPush && config.gitAutoCommit),
            published: false,
            buildMode,
            buildDurationMs,
            catalog: result.catalog,
            warnings,
            error: `已导入 ${result.imported.length} 篇并写入源文件${gitInfo.committed ? '并提交 Git' : ''}，但${built.failedVariant === 'public' ? '公开视图' : '完整视图'}构建未通过，线上仍显示上一版本。`,
            buildLogTail: built.logTail,
            buildLogName: built.logName,
          },
        };
      }
    }

    if (config.gitPush && config.gitAutoCommit) scheduleGitSync();

    const secs = (buildDurationMs / 1000).toFixed(1);
    const publishText = config.autoBuild
      ? `已自动构建并发布上线（${buildMode === 'content-only' ? '内容快速构建' : '完整构建'} ${secs} 秒，release ${releaseName}，无需重启服务）`
      : '已写入源文件（当前配置未开启自动构建发布）';
    const gitText = gitInfo.committed
      ? config.gitPush
        ? '，本地 Git 已提交（GitHub 后台自动同步中，无需等待）'
        : '，本地 Git 已提交'
      : '';
    return {
      httpStatus: 200,
      body: {
        ...baseBody,
        savedToGit: true,
        catalog: result.catalog,
        gitCommitted: gitInfo.committed,
        gitCommitSha: gitInfo.commitSha,
        gitPushed: gitInfo.pushed,
        gitPushScheduled: Boolean(config.gitPush && config.gitAutoCommit),
        published: config.autoBuild,
        buildMode,
        release: releaseName,
        buildDurationMs,
        warnings,
        message: `导入 ${result.imported.length} 篇成功${result.skipped.length ? `（另跳过 ${result.skipped.length} 个不合规文件，见 skipped）` : ''}${gitText}。${publishText}。`,
      },
    };
  }

  function serveStaticFile(req, res, absPath, mimeType, cacheControl) {
    const stat = fs.statSync(absPath);
    res.statusCode = 200;
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Vary', 'Cookie');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(absPath);
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    stream.pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res, config.publicOrigin);

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendText(res, 400, 'Bad Request');
      return;
    }

    let rawPath;
    try {
      rawPath = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: 'URL 编码不合法' });
      return;
    }

    const base = config.basePath;
    const session = auth.authenticateRequest(req);
    req.__kbSession = session;
    const client = auth.classifyClient(req, session);

    try {
      if (rawPath === '/' && base) {
        res.statusCode = 302;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Location', `${base}/`);
        res.end();
        return;
      }

      let rel = null;
      if (!base) {
        rel = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
      } else if (rawPath === base || rawPath === `${base}/`) {
        rel = '/';
      } else if (rawPath.startsWith(`${base}/`)) {
        rel = rawPath.slice(base.length);
      }

      const isCallbackRequest =
        req.method === 'GET' && (rawPath === config.oauthCallbackPath || (rel !== null && rel === '/auth/callback'));

      if (rawPath === '/api/health' || (rel !== null && rel === '/api/health')) {
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, service: 'rill-dev-kb', mode: 'live' });
          return;
        }
      }

      if (rel !== null && rel === '/auth/login') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        if (!client.allowedNetwork) {
          sendText(res, 403, '仅限公司内网或 VPN 访问');
          return;
        }
        if (!rateAllow(`login:${client.ip || req.socket.remoteAddress}`, 30, 300_000)) {
          sendText(res, 429, '登录请求过于频繁，请稍后再试');
          return;
        }
        auth.beginLogin(req, res, url);
        return;
      }

      if (isCallbackRequest) {
        if (!client.allowedNetwork) {
          sendText(res, 403, '仅限公司内网或 VPN 访问');
          return;
        }
        await auth.completeLogin(req, res, url.searchParams);
        return;
      }

      if (rel !== null && rel === '/auth/logout') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        const err = auth.checkMutationOrigin(req, config.publicOrigin, 'login', session);
        if (err) {
          sendJson(res, 403, { ok: false, error: err });
          return;
        }
        auth.logout(req, res, session);
        return;
      }

      if (rel !== null && (rel === '/api/auth/session' || rel === '/auth/session')) {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        const blockReason = session ? auth.getWriteBlockedReason(client, session) : auth.getWriteBlockedReason(client, null);
        const mkInfo = await marketAccess.check(session?.openId || '');
        sendJson(res, 200, {
          ok: true,
          mode: 'live',
          authRequired: config.authMode === 'feishu',
          authenticated: config.authMode === 'feishu' ? Boolean(session) : true,
          user: session ? { name: session.name } : null,
          isAdmin: client.isAdmin,
          canWrite: client.isAdmin,
          canAccessPc: client.canWrite,
          marketAccess: {
            allowed: mkInfo.allowed,
            canEdit: hasMarketEditRight(session?.openId || '', client),
            code: mkInfo.code,
            reason: mkInfo.reason,
          },
          csrfToken: session ? session.csrfToken : '',
          expiresAt: session ? session.expiresAt : null,
          writeBlockedReason: blockReason,
          sessionCookiePath: base || '/',
          sessionCookieName: SESSION_COOKIE_NAME,
          callbackMarkerCookieName: CB_MARKER_COOKIE_NAME,
        });
        return;
      }

      if (rel !== null && rel.startsWith('/api/agent/')) {
        if (!client.allowedNetwork) {
          sendJson(res, 403, { ok: false, error: '仅限公司内网或 VPN 访问' });
          return;
        }
        const actor = agentTokens.validateToken(getBearerToken(req));
        if (!actor) {
          sendJson(res, 401, { ok: false, error: 'Agent 编辑令牌无效、已过期，或对应管理员已不在管理员名单中' }, { 'WWW-Authenticate': 'Bearer' });
          return;
        }
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { ok: false, error: '禁止跨站请求' });
          return;
        }

        if (req.method === 'GET' && rel === '/api/agent/me') {
          sendJson(res, 200, {
            ok: true,
            mode: 'agent-token',
            scope: 'kb:edit',
            actor: { name: actor.name },
            expiresAt: actor.expiresAt,
          });
          return;
        }

        if (req.method === 'GET' && rel === '/api/agent/page') {
          try {
            const catalogNow = loadCatalog(config.repoDir);
            if (catalogTouchesMarket(catalogNow, {
              groupId: String(url.searchParams.get('group') || ''),
              slug: String(url.searchParams.get('slug') || ''),
            })) {
              const mkAgent = await marketAccess.check(actor.openId || '');
              if (!mkAgent.allowed) {
                throw Object.assign(new Error(mkAgent.reason || '无市场分析板块访问权限'), { statusCode: 403 });
              }
            }
            const data = readPageForEditor(
              String(url.searchParams.get('group') || ''),
              String(url.searchParams.get('slug') || ''),
              config.repoDir,
            );
            sendJson(res, 200, { ok: true, page: data });
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (req.method === 'POST' && rel === '/api/agent/save') {
          const ct = String(req.headers['content-type'] || '');
          if (!ct.startsWith('application/json')) {
            sendJson(res, 415, { ok: false, error: 'Content-Type 必须为 application/json' });
            return;
          }
          if (!rateAllow(`save:agent-token:${actor.tokenId}`, 20, 600_000)) {
            sendJson(res, 429, { ok: false, error: '保存操作过于频繁，请稍后再试' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          try {
            const outcome = await enqueueSave(() =>
              performSave(payload, { name: actor.name, openId: actor.openId, subjectHash: actor.subjectHash }),
            );
            sendJson(res, outcome.httpStatus, { ...outcome.body, via: 'agent-token' });
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (req.method === 'POST' && rel === '/api/agent/upload') {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!ct.startsWith('application/octet-stream')) {
            sendJson(res, 415, { ok: false, error: '上传接口 Body 须为文件原始字节，Content-Type: application/octet-stream' });
            return;
          }
          if (!rateAllow(`upload:agent-token:${actor.tokenId}`, 30, 600_000)) {
            sendJson(res, 429, { ok: false, error: '上传过于频繁，请稍后再试' });
            return;
          }
          await handleAttachmentUpload(req, res, url, actor.name, 'agent-token');
          return;
        }

        if (req.method === 'POST' && rel === '/api/agent/validate') {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!ct.startsWith('application/json')) {
            sendJson(res, 415, { ok: false, error: 'Content-Type 必须为 application/json' });
            return;
          }
          if (!rateAllow(`validate:agent-token:${actor.tokenId}`, 120, 600_000)) {
            sendJson(res, 429, { ok: false, error: '预检请求过于频繁，请稍后再试' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          const result = validateSavePayloadForKb({ payload, repoRoot: config.repoDir, basePath: base || '/' });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === 'POST' && rel === '/api/agent/import') {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!ct.startsWith('application/json')) {
            sendJson(res, 415, { ok: false, error: 'Content-Type 必须为 application/json' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          const isDry = payload.dryRun === true;
          if (!rateAllow(isDry ? `import-dryrun:agent-token:${actor.tokenId}` : `import:agent-token:${actor.tokenId}`, isDry ? 120 : 10, 600_000)) {
            sendJson(res, 429, { ok: false, error: '导入请求过于频繁，请稍后再试' });
            return;
          }
          try {
            const outcome = await enqueueSave(() =>
              performImport(payload, { name: actor.name, openId: actor.openId, subjectHash: actor.subjectHash }),
            );
            sendJson(res, outcome.httpStatus, { ...outcome.body, via: 'agent-token' });
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: '接口不存在' });
        return;
      }

      if (rel !== null && (rel.startsWith('/api/admin/') || rel === '/api/save')) {
        if (!client.allowedNetwork) {
          sendJson(res, 403, { ok: false, error: '仅限公司内网或 VPN 访问' });
          return;
        }
        if (config.authMode === 'feishu' && !session) {
          sendJson(res, 401, { ok: false, error: '请先登录飞书' });
          return;
        }
        const isMarketOnlyEditor = !client.isAdmin && hasMarketEditRight(session?.openId || '', client);
        if (!client.isAdmin && !isMarketOnlyEditor) {
          sendJson(res, 403, { ok: false, error: auth.getWriteBlockedReason(client, session) || '仅管理员可操作' });
          return;
        }
        if (isMarketOnlyEditor) {
          // 仅具备市场编辑授权的账号（非全站管理员）：只放行市场编辑必需的 4 个接口。
          // 令牌签发/吊销、状态、批量导入、/api/save 别名、校验预检等一律拒绝。
          const allowedMarketEditorEndpoint =
            (req.method === 'GET' && (rel === '/api/admin/portal' || rel === '/api/admin/page')) ||
            (req.method === 'POST' && (rel === '/api/admin/save' || rel === '/api/admin/upload'));
          if (!allowedMarketEditorEndpoint) {
            sendJson(res, 403, { ok: false, error: '当前账号仅有市场分析板块的编辑授权，无权调用其它管理接口' });
            return;
          }
        }

        if (req.method === 'GET' && rel === '/api/admin/portal') {
          if (req.headers['sec-fetch-site'] === 'cross-site') {
            sendJson(res, 403, { ok: false, error: '禁止跨站读取' });
            return;
          }
          const baseCat = filterCatalogForMarketVisibility(loadCatalog(config.repoDir), hasMarketEditRight(session?.openId || '', client));
          const outCat = client.isAdmin
            ? baseCat
            : { ...baseCat, groups: baseCat.groups.filter((g) => isMarketGroup(g)) };
          sendJson(res, 200, { ok: true, catalog: outCat });
          return;
        }

        if (req.method === 'GET' && rel === '/api/admin/page') {
          if (req.headers['sec-fetch-site'] === 'cross-site') {
            sendJson(res, 403, { ok: false, error: '禁止跨站读取' });
            return;
          }
          if (req.headers['x-wanba'] !== 'admin') {
            sendJson(res, 403, { ok: false, error: '请在站内界面操作' });
            return;
          }
          try {
            const catalogNow = loadCatalog(config.repoDir);
            const touchesMkt = catalogTouchesMarket(catalogNow, {
              groupId: String(url.searchParams.get('group') || ''),
              slug: String(url.searchParams.get('slug') || ''),
            });
            if (isMarketOnlyEditor && !touchesMkt) {
              throw Object.assign(new Error('当前账号仅授权读取市场板块页面的编辑内容'), { statusCode: 403 });
            }
            if (touchesMkt) {
              await requireMarketEditPermission(session?.openId || '', client);
            }
            const data = readPageForEditor(
              String(url.searchParams.get('group') || ''),
              String(url.searchParams.get('slug') || ''),
              config.repoDir,
            );
            sendJson(res, 200, { ok: true, page: data });
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (req.method === 'GET' && rel === '/api/admin/status') {
          const gitRepo = await collectGitRepoStatus();
          sendJson(res, 200, {
            ok: true,
            currentRelease: (() => {
              try {
                return path.basename(fs.realpathSync(config.currentLink));
              } catch {
                return '';
              }
            })(),
            lastPublish,
            gitSync: { ...gitSyncState },
            gitReconcile: { ...gitReconcileState },
            gitRepo,
            uptimeSeconds: Math.floor(process.uptime()),
          });
          return;
        }

        if (req.method === 'GET' && rel === '/api/admin/agent-tokens') {
          if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-wanba'] !== 'admin') {
            sendJson(res, 403, { ok: false, error: '请在站内界面操作' });
            return;
          }
          sendJson(res, 200, { ok: true, tokens: agentTokens.listActive() });
          return;
        }

        if (req.method === 'POST' && rel === '/api/admin/agent-tokens') {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session);
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          if (!rateAllow(`mint-agent-token:${session?.subjectHash || client.ip}`, 30, 3600_000)) {
            sendJson(res, 429, { ok: false, error: '令牌生成过于频繁，请稍后再试' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          try {
            const created = agentTokens.createToken({
              label: payload.label,
              ttlDays: payload.expiresInDays === undefined ? 7 : payload.expiresInDays,
              ownerOpenId: session.openId,
              ownerSubjectHash: session.subjectHash,
              ownerName: session.name,
            });
            sendJson(res, 200, {
              ok: true,
              token: created.token,
              meta: created.meta,
              message: '令牌已生成。完整令牌仅此一次返回，服务器只保存哈希，请立即复制保存。',
            });
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (req.method === 'POST' && rel === '/api/admin/agent-tokens/revoke') {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session);
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          let removed = false;
          try {
            removed = agentTokens.revoke(String(payload.id || ''));
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '吊销令牌写入失败，请重试' });
            return;
          }
          if (!removed) {
            sendJson(res, 404, { ok: false, error: '令牌不存在或已失效' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method === 'POST' && rel === '/api/admin/upload') {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session, 'application/octet-stream');
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          if (!rateAllow(`upload:admin:${session?.subjectHash || client.ip}`, 40, 600_000)) {
            sendJson(res, 429, { ok: false, error: '上传过于频繁，请稍后再试' });
            return;
          }
          await handleAttachmentUpload(req, res, url, session.name, 'web-admin');
          return;
        }

        if (req.method === 'POST' && rel === '/api/admin/validate') {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session);
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          const result = validateSavePayloadForKb({ payload, repoRoot: config.repoDir, basePath: base || '/' });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === 'POST' && rel === '/api/admin/import') {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session);
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!ct.startsWith('application/json')) {
            sendJson(res, 415, { ok: false, error: 'Content-Type 必须为 application/json' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          const isDry = payload.dryRun === true;
          if (!rateAllow(isDry ? `import-dryrun:admin:${session?.subjectHash || client.ip}` : `import:admin:${session?.subjectHash || client.ip}`, isDry ? 120 : 10, 600_000)) {
            sendJson(res, 429, { ok: false, error: '导入请求过于频繁，请稍后再试' });
            return;
          }
          try {
            const outcome = await enqueueSave(() => performImport(payload, session));
            sendJson(res, outcome.httpStatus, outcome.body);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (req.method === 'POST' && (rel === '/api/admin/save' || rel === '/api/save')) {
          const err = auth.checkMutationOrigin(req, config.publicOrigin, 'admin', session);
          if (err) {
            sendJson(res, 403, { ok: false, error: err });
            return;
          }
          if (!rateAllow(`save:${session?.subjectHash || client.ip}`, 20, 600_000)) {
            sendJson(res, 429, { ok: false, error: '保存操作过于频繁，请稍后再试' });
            return;
          }
          let payload;
          try {
            payload = await readJsonBody(req, config.maxBodyBytes);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          try {
            const outcome = await enqueueSave(() => performSave(payload, session, client));
            sendJson(res, outcome.httpStatus, outcome.body);
          } catch (error) {
            sendJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: '接口不存在' });
        return;
      }

      if (rel === null) {
        sendText(res, 404, 'Not Found');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }

      if (!client.allowedNetwork) {
        sendText(res, 403, '仅限公司内网或 VPN 访问');
        return;
      }

      let agentAuthorized = false;
      const authorization = String(req.headers.authorization || '');
      if (authorization) {
        if (config.agentApiToken && safeEqual(authorization, `Bearer ${config.agentApiToken}`)) {
          agentAuthorized = true;
        } else if (agentTokens.validateToken(getBearerToken(req))) {
          agentAuthorized = true;
        } else {
          sendJson(res, 401, { ok: false, error: '无效的 Bearer token' }, { 'WWW-Authenticate': 'Bearer' });
          return;
        }
      }

      const isMarketStatic = isMarketUrlPath(rel, '/');
      const accept = String(req.headers.accept || '');
      const relExt = path.posix.extname(rel);
      const isPageRequest = accept.includes('text/html') || relExt === '' || relExt === '.html' || relExt === '.md';

      if (isMarketStatic && config.authMode === 'feishu' && !session) {
        // 市场页面不接受通用只读 token 或 Bearer 令牌直读，必须是飞书用户本人会话
        if (!authorization && isPageRequest) {
          const nextTarget = `${rawPath}${url.search}`;
          res.statusCode = 302;
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Location', `${base}/auth/login?next=${encodeURIComponent(nextTarget)}`);
          res.end();
        } else {
          sendJson(res, 401, { ok: false, error: '市场分析板块须由飞书用户本人登录并按所属团队鉴权访问，不支持通用 Bearer token' }, { 'WWW-Authenticate': 'Bearer' });
        }
        return;
      }

      if (!agentAuthorized && config.authMode === 'feishu' && !session) {
        if (isPageRequest) {
          const nextTarget = `${rawPath}${url.search}`;
          res.statusCode = 302;
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Location', `${base}/auth/login?next=${encodeURIComponent(nextTarget)}`);
          res.end();
        } else {
          sendJson(res, 401, { ok: false, error: '请先登录飞书' });
        }
        return;
      }

      const mkCheck = await marketAccess.check(session?.openId || '');
      if (isMarketStatic && !mkCheck.allowed) {
        const wantsJsonMarket = accept.includes('application/json') || relExt === '.json' || Boolean(authorization);
        if (wantsJsonMarket) {
          sendJson(res, 403, { ok: false, error: mkCheck.reason, code: mkCheck.code });
        } else {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'private, no-store');
          res.end(buildMarketForbiddenHtml({
            reason: mkCheck.reason,
            homeHref: `${base || ''}/`,
          }));
        }
        return;
      }

      if (rawPath.includes('\\') || rawPath.includes('\0')) {
        sendText(res, 400, 'Bad Request');
        return;
      }
      const segments = rel.split('/').filter(Boolean);
      if (segments.some((seg) => seg === '..' || seg.startsWith('.'))) {
        sendText(res, 404, 'Not Found');
        return;
      }

      const releaseDir = resolveCurrentReleaseDir(config);
      if (!releaseDir) {
        sendText(res, 503, '知识库尚未发布可用版本');
        return;
      }
      const releaseRoot = fs.realpathSync(releaseDir);
      // 非市场路径：有市场权限的用户看完整版（含市场侧边栏/主页/搜索），无权限用户看公开无市场版。
      // 只允许从完整版回退到公开版，绝不允许无权限请求回退读取完整版目录。
      const primaryRoot = resolveVariantRootFromRelease(releaseRoot, (isMarketStatic || mkCheck.allowed) ? 'market' : 'public');
      const fallbackPublicRoot = !isMarketStatic && mkCheck.allowed
        ? resolveVariantRootFromRelease(releaseRoot, 'public')
        : null;
      const rootsToTry = [primaryRoot];
      if (fallbackPublicRoot && fallbackPublicRoot !== primaryRoot) rootsToTry.push(fallbackPublicRoot);

      const cleanRel = rel.replace(/^\/+/, '');
      let candidates;
      if (cleanRel === '') {
        candidates = ['index.html'];
      } else if (cleanRel.endsWith('/')) {
        candidates = [`${cleanRel}index.html`];
      } else if (path.posix.extname(cleanRel)) {
        candidates = [cleanRel];
      } else {
        candidates = [`${cleanRel}.html`, `${cleanRel}/index.html`];
      }

      for (const rootDir of rootsToTry) {
        for (const candidate of candidates) {
          const abs = path.resolve(rootDir, candidate);
          if (abs !== rootDir && !abs.startsWith(rootDir + path.sep)) continue;
          let stat;
          try {
            stat = fs.statSync(abs);
          } catch {
            continue;
          }
          if (!stat.isFile()) continue;
          let realFile;
          try {
            realFile = fs.realpathSync(abs);
          } catch {
            continue;
          }
          if (!realFile.startsWith(rootDir + path.sep)) continue;

          const ext = path.extname(candidate).toLowerCase();
          const mime = MIME_TYPES[ext] || 'application/octet-stream';
          const isHtml = ext === '.html' || ext === '.htm';
          const isMdOrMeta = ext === '.md' || ext === '.txt' || ext === '.json' || ext === '.xml' || cleanRel.startsWith('api/');
          const isStaticAsset = cleanRel.startsWith('static/') || cleanRel.startsWith('demos/') && ext !== '.html';
          const cacheControl = isHtml || isMdOrMeta
            ? 'private, no-store'
            : isStaticAsset
              ? 'private, max-age=31536000, immutable'
              : 'private, max-age=3600';
          serveStaticFile(req, res, realFile, mime, cacheControl);
          return;
        }
      }

      const wantsJson = String(req.headers.accept || '').includes('application/json');
      if (wantsJson) sendJson(res, 404, { ok: false, error: '页面不存在' });
      else sendText(res, 404, '页面不存在');
    } catch (error) {
      console.error('[rill-kb] 请求处理异常:', error instanceof Error ? error.stack || error.message : String(error));
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: '服务器内部错误' });
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 15 * 60_000;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  server.once('close', () => {
    if (gitSyncTimer) clearTimeout(gitSyncTimer);
    if (gitReconcileTimer) clearInterval(gitReconcileTimer);
  });

  return {
    server,
    config,
    auth,
    agentTokens,
    gitSyncState,
    gitReconcileState,
    scheduleGitSync,
    triggerReconcile,
    marketAccess,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const config = loadKbConfig(process.env);
  const { server } = createKbServer({ config });
  server.listen(config.port, config.host, () => {
    console.log(
      `[rill-dev-kb] 已启动 http://${config.host}:${config.port}${config.basePath || '/'} ` +
        `(publicOrigin=${config.publicOrigin}, authMode=${config.authMode}, adminCount=${config.adminFeishuIds.length}, repo=${config.repoDir})`,
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
