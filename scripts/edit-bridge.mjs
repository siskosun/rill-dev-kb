import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  applySavePayload,
  loadCatalog,
  readPageForEditor,
} from './portal-store.ts';
import { projectRoot } from './proc-utils.mjs';

const MAX_BODY_BYTES = 512 * 1024;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

function isAllowedOrigin(origin) {
  return origin === undefined || LOOPBACK_ORIGIN.test(origin);
}

function setCorsHeaders(res, origin) {
  if (origin && LOOPBACK_ORIGIN.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, body, origin) {
  setCorsHeaders(res, origin);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(new Error('请求体超过 512KB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('请求体不是合法的 JSON'));
      }
    });
    req.on('error', (err) => {
      if (!done) reject(err);
    });
  });
}

/**
 * 本地回环写入桥（仅供管理员本机开发编辑使用，绝不对公网/局域网监听）：
 * - 只绑定 127.0.0.1；Host 与 Origin 均校验回环地址，防 DNS rebinding 与外站 CSRF；
 * - 写操作必须带自定义头 X-Rill-Editor: 1 与 application/json（跨源请求须通过 CORS 预检，非回环 Origin 直接不放行）；
 * - 文件写入范围严格由 portal-store.ts 限制在 portal/catalog.json、docs/v1/ 页面与派生索引内。
 */
export function createEditBridgeServer({ root = projectRoot, touchConfig = false } = {}) {
  const configPath = path.join(root, 'rspress.config.ts');

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const host = req.headers.host || '';

    if (!LOOPBACK_HOST.test(host)) {
      sendJson(res, 403, { ok: false, error: '拒绝非回环 Host 请求' }, undefined);
      return;
    }
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: '拒绝非回环来源 Origin 请求' }, undefined);
      return;
    }

    if (req.method === 'OPTIONS') {
      setCorsHeaders(res, origin);
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Rill-Editor');
      res.setHeader('Access-Control-Max-Age', '600');
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'rill-kb-edit-bridge',
          version: 1,
          rootName: path.basename(root),
        }, origin);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/portal') {
        sendJson(res, 200, { ok: true, catalog: loadCatalog(root) }, origin);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/page') {
        const data = readPageForEditor(
          String(url.searchParams.get('group') || ''),
          String(url.searchParams.get('slug') || ''),
          root,
        );
        sendJson(res, 200, { ok: true, page: data }, origin);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/save') {
        if (req.headers['x-rill-editor'] !== '1') {
          sendJson(res, 403, { ok: false, error: '缺少 X-Rill-Editor 请求头' }, origin);
          return;
        }
        const contentType = String(req.headers['content-type'] || '');
        if (!contentType.includes('application/json')) {
          sendJson(res, 415, { ok: false, error: 'Content-Type 必须为 application/json' }, origin);
          return;
        }
        const payload = await readJsonBody(req);
        const result = applySavePayload(payload, root);
        // 仅在本次保存没有触发 docs/ 文件 add/unlink 事件时 touch 配置，保证只触发一次 dev 重启（不双重重启竞争端口）
        if (touchConfig && !result.fileStructureChanged && fs.existsSync(configPath)) {
          const now = new Date();
          fs.utimesSync(configPath, now, now);
        }
        sendJson(res, 200, result, origin);
        return;
      }

      sendJson(res, 404, { ok: false, error: '接口不存在' }, origin);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }, origin);
    }
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.KB_EDIT_PORT || 4175);
  const server = createEditBridgeServer({ root: projectRoot, touchConfig: true });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[edit-bridge] 本地写入桥已启动: http://127.0.0.1:${port}（仅本机回环可访问，写入 Git 源文件）`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
