import { spawn } from 'node:child_process';
import { createEditBridgeServer } from './edit-bridge.mjs';
import { projectRoot, rspressBin } from './proc-utils.mjs';

const editPort = Number(process.env.KB_EDIT_PORT || 4175);
const devPort = Number(process.env.KB_DEV_PORT || 4173);
const devHost = '127.0.0.1';

const bridge = createEditBridgeServer({ root: projectRoot, touchConfig: true });

function startBridge() {
  return new Promise((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(editPort, '127.0.0.1', () => resolve());
  });
}

await startBridge();
console.log(`[edit:dev] 本地写入桥就绪: http://127.0.0.1:${editPort}（写入仓库源文件）`);

const devChild = spawn(
  process.execPath,
  [rspressBin, 'dev', '--host', devHost, '--port', String(devPort)],
  {
    cwd: projectRoot,
    env: { ...process.env, RSPRESS_PERSISTENT_CACHE: 'false' },
    stdio: 'inherit',
  },
);

console.log(`[edit:dev] Rspress 开发服务器启动中: http://${devHost}:${devPort}/ （管理页: http://${devHost}:${devPort}/admin ）`);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    devChild.kill('SIGTERM');
  } catch {
    // 子进程可能已退出
  }
  bridge.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 2000).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
devChild.on('exit', (code) => shutdown(code ?? 0));
