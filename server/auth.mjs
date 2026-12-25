import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { createSessionStore } from './session-store.mjs';

const STATE_TTL_MS = 5 * 60_000;
export const SESSION_COOKIE_NAME = 'rill_kb_session';
export const STATE_COOKIE_NAME = 'rill_kb_auth_state';
export const NEXT_COOKIE_NAME = 'rill_kb_auth_next';
export const CB_MARKER_COOKIE_NAME = 'rill_kb_oauth_cb';
export const CB_MARKER_COOKIE_VALUE = 'rillkb1';

export const DEFAULT_PRIVATE_CIDRS = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

const MOBILE_UA_RE =
  /Android|iPhone|iPad|iPod|HarmonyOS|OpenHarmony|BlackBerry|IEMobile|Opera Mini|Windows Phone|Mobile|UCBrowser|MQQBrowser/i;

function envStr(env, name, fallback = '') {
  const v = env[name];
  return v === undefined ? fallback : String(v).trim();
}

function envBool(env, name, fallback) {
  const raw = envStr(env, name, '').toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function envList(env, name, fallback = []) {
  const raw = envStr(env, name, '');
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function hmac(secret, value) {
  return crypto.createHmac('sha256', secret).update(String(value)).digest('base64url');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

export function parseCookies(req) {
  const result = {};
  const raw = String(req?.headers?.cookie || '');
  for (const pair of raw.split(';')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const key = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

export function normalizeBasePath(raw) {
  const trimmed = String(raw ?? '/kb')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

export function normalizeCallbackPath(raw, basePath) {
  const fallback = `${basePath}/auth/callback`;
  const value = String(raw ?? fallback).trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.includes('?') || value.includes('#')) {
    throw new Error(`非法的 OAuth 回调路径: ${value}`);
  }
  const cleaned = value.length > 1 ? value.replace(/\/+$/, '') : value;
  if (cleaned === '/' || cleaned.length > 200 || /[\s\x00-\x1f]/.test(cleaned)) {
    throw new Error(`非法的 OAuth 回调路径: ${value}`);
  }
  return cleaned;
}

export function safeNextPath(value, basePath = '') {
  const raw = String(value || '');
  const fallback = `${basePath}/`;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return fallback;
  }
  for (const candidate of [raw, decoded]) {
    if (
      !candidate.startsWith('/') ||
      candidate.startsWith('//') ||
      candidate.includes('\\') ||
      /[\u0000-\u001f\u007f]/.test(candidate) ||
      candidate.length > 512 ||
      candidate.startsWith('/auth/')
    ) {
      return fallback;
    }
  }
  if (basePath) {
    if (decoded !== basePath && !decoded.startsWith(`${basePath}/`)) return fallback;
    if (decoded === basePath || decoded.startsWith(`${basePath}/auth/`)) return fallback;
  } else if (decoded.startsWith('/auth/')) {
    return fallback;
  }
  return raw;
}

export function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(s)) s = s.slice(7);
  if (!net.isIP(s)) return '';
  if (net.isIPv6(s)) return expandIpv6(s);
  return s;
}

function expandIpv6(ip) {
  const lower = ip.toLowerCase();
  const halves = lower.split('::');
  if (halves.length > 2) return lower;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return lower;
  const full = [...left, ...Array(missing).fill('0'), ...right].map((p) => p.padStart(4, '0'));
  return full.join(':');
}

function ipv4ToBigInt(ip) {
  return ip.split('.').reduce((acc, oct) => (acc << 8n) + BigInt(Number(oct)), 0n);
}

function ipv6ToBigInt(expanded) {
  return expanded.split(':').reduce((acc, h) => (acc << 16n) + BigInt(parseInt(h, 16)), 0n);
}

export function compileCidrList(list) {
  const rules = [];
  for (const raw of list || []) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const [addrRaw, prefixRaw] = s.split('/');
    const addr = normalizeIp(addrRaw);
    if (!addr) continue;
    const ver = net.isIP(addr);
    const bits = ver === 4 ? 32 : 128;
    const prefix = prefixRaw === undefined ? bits : Math.max(0, Math.min(bits, Number(prefixRaw)));
    if (!Number.isInteger(prefix)) continue;
    const val = ver === 4 ? ipv4ToBigInt(addr) : ipv6ToBigInt(addr);
    const mask = prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
    rules.push({ ver, net: val & mask, mask });
  }
  return rules;
}

export function ipMatches(ip, rules) {
  if (!ip || !rules.length) return false;
  const ver = net.isIP(ip);
  if (!ver) return false;
  const val = ver === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  for (const r of rules) {
    if (r.ver === ver && (val & r.mask) === r.net) return true;
  }
  return false;
}

export function loadKbConfig(env = process.env) {
  const host = envStr(env, 'HOST', '127.0.0.1');
  const port = Number(envStr(env, 'PORT', '18120'));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`非法 PORT: ${env.PORT}`);

  const publicOrigin = envStr(env, 'KB_PUBLIC_ORIGIN', `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  let parsedOrigin;
  try {
    parsedOrigin = new URL(publicOrigin);
  } catch {
    throw new Error(`非法 KB_PUBLIC_ORIGIN: ${publicOrigin}`);
  }
  if (parsedOrigin.origin !== publicOrigin) {
    throw new Error(`KB_PUBLIC_ORIGIN 只能包含协议、域名与端口（不含路径）: ${publicOrigin}`);
  }

  const basePath = normalizeBasePath(env.KB_BASE_PATH === undefined ? '/kb' : env.KB_BASE_PATH);
  const oauthCallbackPath = normalizeCallbackPath(env.KB_OAUTH_CALLBACK_PATH, basePath);
  const authMode = envStr(env, 'AUTH_MODE', 'feishu').toLowerCase();

  const authSessionTtlSeconds = Number(envStr(env, 'AUTH_SESSION_TTL_SECONDS', '28800'));
  const repoDir = path.resolve(envStr(env, 'KB_REPO_DIR', process.cwd()));
  const releasesDir = path.resolve(envStr(env, 'KB_RELEASES_DIR', path.join(repoDir, '..', 'releases')));
  const currentLink = path.resolve(envStr(env, 'KB_CURRENT_LINK', path.join(repoDir, '..', 'current')));
  const dataDir = path.resolve(envStr(env, 'KB_DATA_DIR', path.join(repoDir, '..', 'data')));

  const cfg = {
    host,
    port,
    publicOrigin,
    basePath,
    oauthCallbackPath,
    authMode,
    feishuAppId: envStr(env, 'FEISHU_APP_ID'),
    feishuAppSecret: envStr(env, 'FEISHU_APP_SECRET'),
    feishuTenantKey: envStr(env, 'FEISHU_TENANT_KEY'),
    feishuAuthorizeUrl: envStr(env, 'FEISHU_AUTHORIZE_URL', 'https://accounts.feishu.cn/open-apis/authen/v1/authorize'),
    feishuApiBase: envStr(env, 'FEISHU_API_BASE', 'https://open.feishu.cn'),
    authSessionSecret: envStr(env, 'AUTH_SESSION_SECRET'),
    authSessionTtlSeconds,
    adminFeishuIds: envList(env, 'ADMIN_FEISHU_IDS', []),
    marketAccessOpenIds: envList(env, 'KB_MARKET_ACCESS_OPEN_IDS', []),
    marketEditOpenIds: envList(env, 'KB_MARKET_EDIT_OPEN_IDS', []),
    requirePrivateIp: envBool(env, 'REQUIRE_PRIVATE_IP', true),
    allowedCidrs: envList(env, 'ALLOWED_CIDRS', []),
    pcIps: envList(env, 'PC_IPS', []),
    mobileIps: envList(env, 'MOBILE_IPS', []),
    adminIps: envList(env, 'ADMIN_IPS', []),
    trustedProxies: envList(env, 'TRUSTED_PROXIES', ['127.0.0.1']),
    agentApiToken: envStr(env, 'KB_AGENT_API_TOKEN', ''),
    repoDir,
    releasesDir,
    currentLink,
    dataDir,
    nodeBin: envStr(env, 'KB_NODE_BIN', process.execPath),
    gitBin: envStr(env, 'KB_GIT_BIN', 'git'),
    gitAutoCommit: envBool(env, 'KB_GIT_AUTOCOMMIT', true),
    gitPush: envBool(env, 'KB_GIT_PUSH', true),
    gitBranch: envStr(env, 'KB_GIT_BRANCH', 'main'),
    fastContentBuild: envBool(env, 'KB_FAST_CONTENT_BUILD', true),
    gitSyncDebounceMs: Number(envStr(env, 'KB_GIT_SYNC_DEBOUNCE_MS', '4000')),
    saveBaseCheck: envBool(env, 'KB_SAVE_BASE_CHECK', true),
    gitFetchTimeoutMs: Number(envStr(env, 'KB_GIT_FETCH_TIMEOUT_MS', '15000')),
    gitReconcileIntervalMs: Number(envStr(env, 'KB_GIT_RECONCILE_INTERVAL_MS', '45000')),
    autoBuild: envBool(env, 'KB_AUTO_BUILD', true),
    keepReleases: Number(envStr(env, 'KB_KEEP_RELEASES', '5')),
    maxBodyBytes: Number(envStr(env, 'KB_MAX_BODY_BYTES', String(512 * 1024))),
    maxUploadBytes: Number(envStr(env, 'KB_MAX_UPLOAD_BYTES', String(20 * 1024 * 1024))),
    buildTimeoutMs: Number(envStr(env, 'KB_BUILD_TIMEOUT_MS', String(10 * 60_000))),
    allowCustomFeishuUrls: envBool(env, 'KB_ALLOW_CUSTOM_FEISHU_URLS', false),
  };

  validateKbConfig(cfg);
  return cfg;
}

export function validateKbConfig(cfg) {
  const errors = [];
  if (cfg.authMode !== 'feishu' && cfg.authMode !== 'none') {
    errors.push(`不支持的 AUTH_MODE: ${cfg.authMode}`);
  }
  if (cfg.authMode === 'none') {
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(cfg.host);
    if (!loopback) errors.push('AUTH_MODE=none 仅允许绑定本机回环地址');
  }
  if (cfg.authMode === 'feishu') {
    if (!cfg.feishuAppId) errors.push('缺少 FEISHU_APP_ID');
    if (!cfg.feishuAppSecret) errors.push('缺少 FEISHU_APP_SECRET');
    if (!cfg.feishuTenantKey) errors.push('缺少 FEISHU_TENANT_KEY');
    if (!cfg.authSessionSecret || cfg.authSessionSecret.length < 32) errors.push('AUTH_SESSION_SECRET 至少 32 个字符');
    if (!Array.isArray(cfg.adminFeishuIds) || !cfg.adminFeishuIds.length) errors.push('ADMIN_FEISHU_IDS 至少配置一个管理员 open_id');
    if (!(cfg.authSessionTtlSeconds > 0 && cfg.authSessionTtlSeconds <= 86400)) errors.push('AUTH_SESSION_TTL_SECONDS 应在 (0, 86400] 内');
    if (!cfg.requirePrivateIp) {
      if (!cfg.allowCustomFeishuUrls) errors.push('飞书模式下 REQUIRE_PRIVATE_IP 必须开启');
    } else if (!cfg.allowedCidrs.length) {
      errors.push('缺少 ALLOWED_CIDRS');
    }
    if (!cfg.pcIps.length) errors.push('缺少 PC_IPS（受管电脑网段）');
    if (!cfg.trustedProxies.length) errors.push('缺少 TRUSTED_PROXIES');
    if (!cfg.allowCustomFeishuUrls) {
      if (!cfg.feishuAuthorizeUrl.startsWith('https://accounts.feishu.cn/')) errors.push('FEISHU_AUTHORIZE_URL 必须是飞书官方地址');
      if (cfg.feishuApiBase !== 'https://open.feishu.cn') errors.push('FEISHU_API_BASE 必须是 https://open.feishu.cn');
      if (!cfg.publicOrigin.startsWith('https://') && cfg.host !== '127.0.0.1' && cfg.host !== '::1') {
        errors.push('非回环生产环境 KB_PUBLIC_ORIGIN 必须使用 https://');
      }
    }
  }
  if (!Number.isFinite(cfg.maxBodyBytes) || cfg.maxBodyBytes <= 0 || cfg.maxBodyBytes > 10 * 1024 * 1024) {
    errors.push('KB_MAX_BODY_BYTES 非法');
  }
  if (!Number.isFinite(cfg.maxUploadBytes) || cfg.maxUploadBytes <= 0 || cfg.maxUploadBytes > 100 * 1024 * 1024) {
    errors.push('KB_MAX_UPLOAD_BYTES 非法（应在 1 字节～100MB 之间）');
  }
  if (!Number.isFinite(cfg.gitSyncDebounceMs) || cfg.gitSyncDebounceMs < 0 || cfg.gitSyncDebounceMs > 120000) {
    errors.push('KB_GIT_SYNC_DEBOUNCE_MS 非法（0～120000 毫秒）');
  }
  if (!Number.isFinite(cfg.gitFetchTimeoutMs) || cfg.gitFetchTimeoutMs < 1000 || cfg.gitFetchTimeoutMs > 120000) {
    errors.push('KB_GIT_FETCH_TIMEOUT_MS 非法（1000～120000 毫秒）');
  }
  if (!Number.isFinite(cfg.gitReconcileIntervalMs) || cfg.gitReconcileIntervalMs < 0 || cfg.gitReconcileIntervalMs > 600000) {
    errors.push('KB_GIT_RECONCILE_INTERVAL_MS 非法（0～600000 毫秒，0 表示关闭周期同步）');
  }
  for (const [key, label] of [['marketAccessOpenIds', 'KB_MARKET_ACCESS_OPEN_IDS'], ['marketEditOpenIds', 'KB_MARKET_EDIT_OPEN_IDS']]) {
    if (cfg[key] === undefined) continue;
    if (!Array.isArray(cfg[key]) || cfg[key].some((id) => typeof id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(id))) {
      errors.push(`${label} 格式非法（应为逗号分隔的飞书 open_id，均以 ou_ 开头）`);
    }
  }
  if (errors.length) throw new Error('知识库服务配置无效：' + errors.join('；'));
}

function cookieHeader(name, value, { maxAge, secure, path: cookiePath }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${cookiePath}`, 'SameSite=Lax', 'HttpOnly'];
  if (secure) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  return parts.join('; ');
}

function appendSetCookie(res, cookie) {
  const prior = res.getHeader('Set-Cookie');
  const list = prior === undefined ? [] : Array.isArray(prior) ? prior : [prior];
  list.push(cookie);
  res.setHeader('Set-Cookie', list);
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export function createAuthService(cfg, { fetchImpl = fetch, now = () => Date.now(), sessionStore } = {}) {
  const store =
    sessionStore ||
    createSessionStore({
      filePath: path.join(cfg.dataDir, 'sessions.json'),
      now,
    });

  const secret = cfg.authSessionSecret;
  const adminRules = compileCidrList(cfg.adminIps);
  const proxyRules = compileCidrList(cfg.trustedProxies);
  const mobileRules = compileCidrList(cfg.mobileIps);
  const pcRules = compileCidrList(cfg.pcIps);
  const allowedRules = compileCidrList(cfg.allowedCidrs.length ? cfg.allowedCidrs : DEFAULT_PRIVATE_CIDRS);

  const cookieSecure = cfg.publicOrigin.startsWith('https://');
  const sessionCookiePath = cfg.basePath || '/';
  const oauthCookiePath = cfg.oauthCallbackPath;

  function signedToken(token) {
    return token + '.' + hmac(secret, token);
  }

  function tokenFromCookie(raw) {
    if (typeof raw !== 'string') return '';
    const separator = raw.lastIndexOf('.');
    if (separator <= 0) return '';
    const token = raw.slice(0, separator);
    const signature = raw.slice(separator + 1);
    return safeEqual(signature, hmac(secret, token)) ? token : '';
  }

  function getClientIp(req) {
    const peer = normalizeIp(req.socket?.remoteAddress || '');
    if (cfg.authMode === 'feishu') {
      const forwardedRaw = req.headers['x-forwarded-for'];
      const forwarded = typeof forwardedRaw === 'string' ? forwardedRaw.trim() : '';
      const realIpRaw = req.headers['x-real-ip'];
      const realIp = typeof realIpRaw === 'string' ? realIpRaw.trim() : '';
      return ipMatches(peer, proxyRules) &&
        req.headers['x-forwarded-proto'] === 'https' &&
        net.isIP(forwarded) &&
        forwarded === realIp
        ? normalizeIp(forwarded)
        : '';
    }
    if (!peer || !proxyRules.length || !ipMatches(peer, proxyRules)) return peer;
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((p) => normalizeIp(p)).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!ipMatches(parts[i], proxyRules)) return parts[i];
      }
      if (parts.length) return parts[0];
    }
    const xri = req.headers['x-real-ip'];
    if (typeof xri === 'string') {
      const n = normalizeIp(xri);
      if (n) return n;
    }
    return peer;
  }

  function isMobileRequest(req, ip) {
    if (ipMatches(ip, mobileRules)) return true;
    if (req.headers['sec-ch-ua-mobile'] === '?1') return true;
    const ua = String(req.headers['user-agent'] || '');
    return MOBILE_UA_RE.test(ua);
  }

  function classifyClient(req, session = null) {
    const ip = getClientIp(req);
    const allowedNetwork = !cfg.requirePrivateIp || ipMatches(ip, allowedRules);
    const isMobile = isMobileRequest(req, ip);
    const isPcAllowed = (!cfg.pcIps.length && cfg.authMode !== 'feishu') || ipMatches(ip, pcRules);
    const authRequired = cfg.authMode === 'feishu';
    const authenticated = !authRequired || Boolean(session);
    const canWrite = allowedNetwork && !isMobile && isPcAllowed && Boolean(ip) && authenticated;
    const isAdmin = authRequired
      ? Boolean(
          canWrite &&
            session &&
            cfg.adminFeishuIds.includes(session.openId) &&
            (!cfg.adminIps.length || ipMatches(ip, adminRules)),
        )
      : Boolean(canWrite);
    return {
      ip,
      allowedNetwork,
      isMobile,
      isPcAllowed,
      authRequired,
      authenticated,
      canWrite,
      isAdmin,
    };
  }

  function getWriteBlockedReason(client, session = null) {
    if (!client.allowedNetwork) return '仅限公司内网或 VPN 访问';
    if (client.authRequired && !session) return '请先使用飞书登录';
    if (client.isMobile) return '移动端只读，请在受管电脑浏览器上操作';
    if (!client.isPcAllowed) return '当前网络不在受管电脑网段（PC_IPS）内';
    if (!client.ip) return '无法确认客户端 IP，已按只读处理';
    if (!client.isAdmin) return '当前飞书账号为普通员工（只读），仅知识库管理员可在线编辑';
    return '';
  }

  function authenticateRequest(req) {
    if (cfg.authMode !== 'feishu') return null;
    const cookies = parseCookies(req);
    const token = tokenFromCookie(cookies[SESSION_COOKIE_NAME]);
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    const row = store.sessions.get(tokenHash);
    if (!row || row.expiresAt <= now() || row.origin !== cfg.publicOrigin) {
      if (row && row.expiresAt <= now()) {
        store.sessions.delete(tokenHash);
        try {
          store.persistSessions();
        } catch (error) {
          console.error('[rill-kb] 会话持久化失败:', error instanceof Error ? error.message : String(error));
        }
      }
      return null;
    }
    return {
      tokenHash,
      subjectHash: row.subjectHash,
      name: row.name,
      openId: row.openId,
      csrfToken: row.csrfToken,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    };
  }

  function checkMutationOrigin(req, expectedOrigin, requiredHeaderValue, session, expectedContentType = 'application/json') {
    if (req.headers['sec-fetch-site'] === 'cross-site') return '禁止跨站提交';
    if (req.headers['x-wanba'] !== requiredHeaderValue) return '请在站内界面操作';
    if (cfg.authMode === 'feishu') {
      if (req.headers.origin !== expectedOrigin) return '请求来源不匹配';
      const expected = Buffer.from(session?.csrfToken || '');
      const actual = Buffer.from(String(req.headers['x-wanba-csrf'] || ''));
      if (!expected.length || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return '会话校验失败，请刷新页面后重试';
      }
    }
    const ct = String(req.headers['content-type'] || '');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !ct.toLowerCase().startsWith(expectedContentType.toLowerCase())) {
      return `请求内容类型无效（须为 ${expectedContentType}）`;
    }
    return '';
  }

  function clearAuthCookies(res) {
    appendSetCookie(
      res,
      cookieHeader(SESSION_COOKIE_NAME, '', { maxAge: 0, secure: cookieSecure, path: sessionCookiePath }),
    );
    for (const name of [STATE_COOKIE_NAME, NEXT_COOKIE_NAME, CB_MARKER_COOKIE_NAME]) {
      appendSetCookie(res, cookieHeader(name, '', { maxAge: 0, secure: cookieSecure, path: oauthCookiePath }));
    }
  }

  function beginLogin(req, res, reqUrl) {
    store.pruneExpired();
    const state = base64url(crypto.randomBytes(32));
    const verifier = base64url(crypto.randomBytes(48));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const redirectUri = cfg.publicOrigin + cfg.oauthCallbackPath;
    const t = now();
    store.pending.set(sha256Hex(state), { verifier, redirectUri, expiresAt: t + STATE_TTL_MS });

    const nextPath = safeNextPath(reqUrl.searchParams.get('next'), cfg.basePath);
    appendSetCookie(res, cookieHeader(STATE_COOKIE_NAME, state, { maxAge: 300, secure: cookieSecure, path: oauthCookiePath }));
    appendSetCookie(res, cookieHeader(NEXT_COOKIE_NAME, nextPath, { maxAge: 300, secure: cookieSecure, path: oauthCookiePath }));
    appendSetCookie(
      res,
      cookieHeader(CB_MARKER_COOKIE_NAME, CB_MARKER_COOKIE_VALUE, { maxAge: 300, secure: cookieSecure, path: oauthCookiePath }),
    );

    const url = new URL(cfg.feishuAuthorizeUrl);
    url.searchParams.set('client_id', cfg.feishuAppId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    res.statusCode = 302;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Location', url.href);
    res.end();
  }

  async function completeLogin(req, res, query) {
    store.pruneExpired();
    const cookies = parseCookies(req);
    const state = String(query.get('state') || '');
    const code = String(query.get('code') || '');
    if (query.get('error') || !state || !code || !safeEqual(cookies[STATE_COOKIE_NAME] || '', state)) {
      clearAuthCookies(res);
      return sendJson(res, 400, { ok: false, error: '飞书登录状态已失效，请重新登录' });
    }
    const stateHash = sha256Hex(state);
    const p = store.pending.get(stateHash);
    store.pending.delete(stateHash);
    const expectedRedirectUri = cfg.publicOrigin + cfg.oauthCallbackPath;
    if (!p || p.expiresAt <= now() || p.redirectUri !== expectedRedirectUri) {
      clearAuthCookies(res);
      return sendJson(res, 400, { ok: false, error: '飞书登录已过期或已被使用，请重新登录' });
    }

    const existing = authenticateRequest(req);
    if (existing) {
      store.sessions.delete(existing.tokenHash);
    }
    clearAuthCookies(res);

    let tokenRes;
    try {
      tokenRes = await fetchImpl(new URL('/open-apis/authen/v2/oauth/token', cfg.feishuApiBase), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: cfg.feishuAppId,
          client_secret: cfg.feishuAppSecret,
          code,
          redirect_uri: expectedRedirectUri,
          code_verifier: p.verifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return sendJson(res, 502, { ok: false, error: '无法连接飞书令牌服务，请稍后重试' });
    }
    if (!tokenRes.ok) return sendJson(res, 502, { ok: false, error: '飞书令牌换取失败，请重新登录' });
    const tokenBody = await tokenRes.json().catch(() => null);
    const accessToken = tokenBody?.access_token || tokenBody?.data?.access_token;
    if (!accessToken || (tokenBody?.code !== undefined && tokenBody.code !== 0)) {
      return sendJson(res, 401, { ok: false, error: '飞书授权校验失败，请重新登录' });
    }

    let userRes;
    try {
      userRes = await fetchImpl(new URL('/open-apis/authen/v1/user_info', cfg.feishuApiBase), {
        headers: { Authorization: 'Bearer ' + accessToken },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return sendJson(res, 502, { ok: false, error: '无法连接飞书用户信息服务，请稍后重试' });
    }
    if (!userRes.ok) return sendJson(res, 502, { ok: false, error: '飞书用户信息读取失败，请重新登录' });
    const userBody = await userRes.json().catch(() => null);
    const info = userBody?.data;
    const openId = info?.open_id;
    if (userBody?.code !== 0 || info?.tenant_key !== cfg.feishuTenantKey || typeof openId !== 'string' || !openId.trim()) {
      return sendJson(res, 401, { ok: false, error: '飞书员工身份验证失败（仅限本企业员工）' });
    }
    const name = String(info.name || '').trim().slice(0, 80);
    if (!name) return sendJson(res, 401, { ok: false, error: '飞书未返回员工姓名' });

    const subjectHash = sha256Hex(JSON.stringify(['feishu-v1', cfg.feishuTenantKey, cfg.feishuAppId, openId]));
    const token = base64url(crypto.randomBytes(32));
    const csrfToken = base64url(crypto.randomBytes(32));
    const t = now();
    const expiresAt = t + cfg.authSessionTtlSeconds * 1000;
    const tokenHash = sha256Hex(token);
    store.sessions.set(tokenHash, {
      tokenHash,
      subjectHash,
      origin: cfg.publicOrigin,
      openId,
      name,
      csrfToken,
      createdAt: t,
      expiresAt,
    });
    try {
      store.persistSessions();
    } catch (error) {
      console.error('[rill-kb] 会话持久化失败:', error instanceof Error ? error.message : String(error));
    }

    const nextLocation = safeNextPath(cookies[NEXT_COOKIE_NAME], cfg.basePath);
    appendSetCookie(
      res,
      cookieHeader(SESSION_COOKIE_NAME, signedToken(token), {
        maxAge: cfg.authSessionTtlSeconds,
        secure: cookieSecure,
        path: sessionCookiePath,
      }),
    );
    res.statusCode = 302;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Location', nextLocation);
    res.end();
  }

  function logout(req, res, session) {
    if (session) {
      for (const [key, row] of store.sessions) {
        if (row.subjectHash === session.subjectHash) store.sessions.delete(key);
      }
      try {
        store.persistSessions();
      } catch (error) {
        console.error('[rill-kb] 会话持久化失败:', error instanceof Error ? error.message : String(error));
      }
    }
    clearAuthCookies(res);
    sendJson(res, 200, { ok: true });
  }

  return {
    store,
    getClientIp,
    classifyClient,
    getWriteBlockedReason,
    authenticateRequest,
    checkMutationOrigin,
    beginLogin,
    completeLogin,
    logout,
  };
}
