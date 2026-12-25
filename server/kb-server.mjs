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
import { applySavePayload, loadCatalog, readPageForEditor } from '../scripts/portal-store.ts';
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

function runChild(command, args, { cwd, env, timeoutMs, maxBufferBytes = 4 * 1024 * 1024 }) {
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
        child.kill('SIGKILL');
      } catch {
        // 进程可能已退出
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
  let gitSyncFailures = 0;
  const stateFile = path.join(config.dataDir, 'publish-state.json');
  try {
    if (fs.existsSync(stateFile)) lastPublish = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    lastPublish = null;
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
      triggerGitSync();
    }, Math.max(0, delayMs));
    if (typeof gitSyncTimer.unref === 'function') gitSyncTimer.unref();
  }

  function scheduleGitSync() {
    if (!config.gitPush || !config.gitAutoCommit) return;
    gitSyncState.pending = true;
    if (gitSyncState.state !== 'running') gitSyncState.state = 'scheduled';
    armGitSyncTimer(config.gitSyncDebounceMs);
  }

  async function runGitSyncOnce() {
    const gitIdentity = {
      GIT_AUTHOR_NAME: 'Rill KB Web Editor',
      GIT_COMMITTER_NAME: 'Rill KB Web Editor',
      GIT_AUTHOR_EMAIL: 'kb-editor@rill-dev-kb.local',
      GIT_COMMITTER_EMAIL: 'kb-editor@rill-dev-kb.local',
    };
    try {
      await runGit(['pull', '--rebase', 'origin', config.gitBranch], gitIdentity);
    } catch (e1) {
      await runGit(['rebase', '--abort'], gitIdentity).catch(() => {});
      return { ok: false, error: e1 instanceof Error ? e1.message : String(e1) };
    }
    try {
      await runGit(['push', 'origin', config.gitBranch], gitIdentity);
    } catch (e2) {
      try {
        await runGit(['pull', '--rebase', 'origin', config.gitBranch], gitIdentity);
        await runGit(['push', 'origin', config.gitBranch], gitIdentity);
      } catch (e3) {
        await runGit(['rebase', '--abort'], gitIdentity).catch(() => {});
        return { ok: false, error: e3 instanceof Error ? e3.message : String(e3) };
      }
    }
    const headSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
    return { ok: true, headSha };
  }

  function triggerGitSync() {
    if (gitSyncState.running || !gitSyncState.pending) return;
    gitSyncState.running = true;
    gitSyncState.pending = false;
    gitSyncState.state = 'running';
    enqueueSave(runGitSyncOnce)
      .then((res) => {
        gitSyncState.running = false;
        gitSyncState.lastSyncAt = new Date().toISOString();
        if (res.ok) {
          gitSyncFailures = 0;
          gitSyncState.state = 'ok';
          gitSyncState.lastError = '';
          gitSyncState.lastSyncedSha = res.headSha;
        } else {
          gitSyncFailures += 1;
          gitSyncState.state = 'error';
          gitSyncState.lastError = String(res.error || 'Git 后台同步失败').slice(0, 400);
          if (gitSyncFailures <= 3) {
            gitSyncState.pending = true;
            armGitSyncTimer(Math.min(120000, 15000 * gitSyncFailures));
          }
        }
        if (gitSyncState.pending && !gitSyncTimer) {
          armGitSyncTimer(config.gitSyncDebounceMs);
        }
      })
      .catch((err) => {
        gitSyncState.running = false;
        gitSyncState.state = 'error';
        gitSyncState.lastError = String(err?.message || err).slice(0, 400);
      });
  }

  async function runGit(args, extraEnv = {}) {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    };
    const fullArgs = ['-c', `safe.directory=${config.repoDir}`, ...args];
    const res = await runChild(config.gitBin, fullArgs, {
      cwd: config.repoDir,
      env,
      timeoutMs: 45_000,
    });
    if (res.code !== 0) {
      throw new Error(`git ${args[0]} 失败（退出码 ${res.code}）：${tailText(res.stderr || res.stdout, 800)}`);
    }
    return res;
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

  async function requireMarketEditPermission(openId) {
    if (config.authMode !== 'feishu') return;
    const mk = await marketAccess.check(openId || '');
    if (!mk.canEdit) {
      const msg = mk.allowed
        ? '你仅有市场分析板块的访问权限，没有编辑权限'
        : (mk.reason || '无市场分析板块访问权限');
      throw Object.assign(new Error(msg), { statusCode: 403 });
    }
  }

  async function assertPayloadMarketAllowed(payload, openId) {
    if (config.authMode !== 'feishu') return;
    const catalog = loadCatalog(config.repoDir);
    if (catalogTouchesMarket(catalog, {
      groupId: payload?.groupId ? String(payload.groupId) : '',
      slug: payload?.slug ? String(payload.slug) : '',
      newGroupDir: payload?.newGroup && typeof payload.newGroup.dir === 'string' ? payload.newGroup.dir : '',
    })) {
      await requireMarketEditPermission(openId);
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

    const dual = await buildDualVariantArtifacts(execNode, {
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

  async function performSave(payload, session) {
    await assertPayloadMarketAllowed(payload, session?.openId);
    const saved = applySavePayload(payload, config.repoDir);
    const warnings = [];
    const gitInfo = { committed: false, commitSha: '', pushed: false };
    const hasGitDir = fs.existsSync(path.join(config.repoDir, '.git'));

    if (config.gitAutoCommit && hasGitDir) {
      const actorName = sanitizeGitIdentityName(session?.name || 'Agent');
      const gitIdentity = {
        GIT_AUTHOR_NAME: actorName,
        GIT_COMMITTER_NAME: actorName,
        GIT_AUTHOR_EMAIL: 'kb-editor@rill-dev-kb.local',
        GIT_COMMITTER_EMAIL: 'kb-editor@rill-dev-kb.local',
      };
      await runGit(['add', '--', 'portal', 'docs'], gitIdentity);
      const staged = (await runGit(['diff', '--cached', '--name-only'], gitIdentity)).stdout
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
      const hasStagedChanges = staged.length > 0;
      if (hasStagedChanges) {
        const safeTitle = String(saved.item?.title || '').replace(/[\r\n"]/g, ' ').slice(0, 40);
        const msg = `docs(kb): ${saved.kind} "${safeTitle}" via web by ${actorName}`;
        await runGit(['-c', `user.name=${actorName}`, '-c', 'user.email=kb-editor@rill-dev-kb.local', 'commit', '-m', msg], gitIdentity);
        gitInfo.committed = true;
        gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
      } else {
        gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
      }

      gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
    } else if (config.gitAutoCommit && !hasGitDir) {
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
    const hasGitDir = fs.existsSync(path.join(config.repoDir, '.git'));
    if (config.gitAutoCommit && hasGitDir) {
      const gitIdentity = {
        GIT_AUTHOR_NAME: actorName,
        GIT_COMMITTER_NAME: actorName,
        GIT_AUTHOR_EMAIL: 'kb-editor@rill-dev-kb.local',
        GIT_COMMITTER_EMAIL: 'kb-editor@rill-dev-kb.local',
      };
      await runGit(['add', '--', 'portal', 'docs'], gitIdentity);
      const staged = (await runGit(['diff', '--cached', '--name-only'], gitIdentity)).stdout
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
        gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
      } else {
        gitInfo.commitSha = (await runGit(['rev-parse', 'HEAD'], gitIdentity)).stdout.trim();
      }
    } else if (config.gitAutoCommit && !hasGitDir) {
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
            canEdit: mkInfo.canEdit === true,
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
        if (!client.isAdmin) {
          sendJson(res, 403, { ok: false, error: auth.getWriteBlockedReason(client, session) || '仅管理员可操作' });
          return;
        }

        if (req.method === 'GET' && rel === '/api/admin/portal') {
          if (req.headers['sec-fetch-site'] === 'cross-site') {
            sendJson(res, 403, { ok: false, error: '禁止跨站读取' });
            return;
          }
          const mkInfo = await marketAccess.check(session?.openId || '');
          sendJson(res, 200, { ok: true, catalog: filterCatalogForMarketVisibility(loadCatalog(config.repoDir), mkInfo.canEdit === true) });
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
            if (catalogTouchesMarket(catalogNow, {
              groupId: String(url.searchParams.get('group') || ''),
              slug: String(url.searchParams.get('slug') || ''),
            })) {
              await requireMarketEditPermission(session?.openId || '');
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
            const outcome = await enqueueSave(() => performSave(payload, session));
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

  return { server, config, auth, agentTokens, gitSyncState, scheduleGitSync, marketAccess };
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
