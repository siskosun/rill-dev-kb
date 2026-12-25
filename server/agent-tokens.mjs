import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TOKEN_PREFIX = 'rkb_pat_';
const MAX_TTL_DAYS = 30;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function hashEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}

function publicMeta(rec) {
  return {
    id: rec.id,
    prefix: rec.prefix,
    label: rec.label,
    ownerName: rec.ownerName,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
  };
}

export function createAgentTokenStore({ filePath, adminFeishuIdsGetter, now = () => Date.now() }) {
  if (typeof adminFeishuIdsGetter !== 'function') {
    throw new Error('agent token store requires adminFeishuIdsGetter');
  }
  const records = new Map();

  function persist() {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ version: 1, tokens: [...records.values()] });
    const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const t = now();
      if (parsed && Array.isArray(parsed.tokens)) {
        for (const r of parsed.tokens) {
          if (r && typeof r.id === 'string' && typeof r.tokenHash === 'string' && r.expiresAt > t && r.ownerOpenId) {
            records.set(r.id, r);
          }
        }
      }
    } catch (error) {
      console.error('[rill-kb] Agent 令牌文件读取失败，已忽略旧文件:', error instanceof Error ? error.message : String(error));
    }
  }

  function createToken({ label, ownerOpenId, ownerSubjectHash, ownerName, ttlDays = 7 }) {
    if (typeof ownerOpenId !== 'string' || !ownerOpenId) throw new Error('缺少令牌归属管理员身份');
    const cleanLabel = String(label ?? '').trim().replace(/[\r\n\x00-\x1f]/g, '').slice(0, 30) || 'Agent 令牌';
    const days = Number(ttlDays);
    if (!Number.isFinite(days) || days < 1 || days > MAX_TTL_DAYS) {
      throw new Error(`令牌有效期须在 1～${MAX_TTL_DAYS} 天之间`);
    }
    const rawToken = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
    const t = now();
    const rec = {
      id: crypto.randomBytes(8).toString('hex'),
      tokenHash: sha256Hex(rawToken),
      prefix: rawToken.slice(0, 16) + '…',
      label: cleanLabel,
      ownerOpenId,
      ownerSubjectHash: ownerSubjectHash || '',
      ownerName: String(ownerName || '管理员').slice(0, 80),
      createdAt: t,
      expiresAt: t + Math.round(days * 86_400_000),
    };
    records.set(rec.id, rec);
    try {
      persist();
    } catch (error) {
      records.delete(rec.id);
      throw error;
    }
    return { token: rawToken, meta: publicMeta(rec) };
  }

  function listActive() {
    const t = now();
    return [...records.values()]
      .filter((r) => r.expiresAt > t)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicMeta);
  }

  function revoke(id) {
    const key = String(id || '');
    if (!records.has(key)) return false;
    records.delete(key);
    persist();
    return true;
  }

  function validateToken(rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.startsWith(TOKEN_PREFIX) || rawToken.length < 30 || rawToken.length > 120) {
      return null;
    }
    const h = sha256Hex(rawToken);
    let found = null;
    for (const rec of records.values()) {
      if (hashEqual(rec.tokenHash, h)) {
        found = rec;
        break;
      }
    }
    if (!found) return null;
    const t = now();
    if (found.expiresAt <= t) {
      records.delete(found.id);
      try {
        persist();
      } catch {
        // 过期清理写盘失败不影响拒绝访问
      }
      return null;
    }
    const currentAdmins = adminFeishuIdsGetter() || [];
    if (!Array.isArray(currentAdmins) || !currentAdmins.includes(found.ownerOpenId)) {
      return null;
    }
    return {
      openId: found.ownerOpenId,
      subjectHash: found.ownerSubjectHash,
      name: found.ownerName,
      tokenId: found.id,
      expiresAt: found.expiresAt,
    };
  }

  return {
    records,
    createToken,
    listActive,
    revoke,
    validateToken,
  };
}
