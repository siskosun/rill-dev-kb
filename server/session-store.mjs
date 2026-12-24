import fs from 'node:fs';
import path from 'node:path';

export function createSessionStore({ filePath = '', now = () => Date.now() } = {}) {
  const sessions = new Map();
  const pending = new Map();

  function pruneExpired() {
    const t = now();
    for (const [key, row] of sessions) {
      if (!row || row.expiresAt <= t) sessions.delete(key);
    }
    for (const [key, row] of pending) {
      if (!row || row.expiresAt <= t) pending.delete(key);
    }
  }

  function persistSessions() {
    if (!filePath) return;
    pruneExpired();
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ version: 1, sessions: [...sessions.values()] });
    const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && Array.isArray(parsed.sessions)) {
        for (const row of parsed.sessions) {
          if (row && typeof row.tokenHash === 'string' && typeof row.expiresAt === 'number') {
            sessions.set(row.tokenHash, row);
          }
        }
      }
      pruneExpired();
    } catch (error) {
      console.error('[rill-kb] 会话文件读取失败，已忽略旧文件:', error instanceof Error ? error.message : String(error));
    }
  }

  return {
    sessions,
    pending,
    pruneExpired,
    persistSessions,
  };
}
