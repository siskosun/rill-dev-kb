import { createRequire } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(projectRoot, 'package.json'));

export const tscBin = path.join(path.dirname(requireFromRoot.resolve('typescript')), 'tsc.js');
export const rspressBin = path.join(
  path.dirname(requireFromRoot.resolve('@rspress/core/package.json')),
  'bin/rspress.js',
);

/**
 * 同步执行子进程（无 shell、输出直通当前终端），非零退出码立即失败。
 */
export function runProcess(command, args, { env = {}, label = args[0] ?? command } = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    throw new Error(`[run] 启动失败 (${label}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`[run] 步骤失败 (${label})，退出码 ${result.status}`);
  }
}

export function runNodeScript(scriptPath, args = [], opts = {}) {
  runProcess(process.execPath, [path.resolve(projectRoot, scriptPath), ...args], {
    ...opts,
    label: opts.label || scriptPath,
  });
}

export function runTypecheck(extraArgs = []) {
  runProcess(process.execPath, [tscBin, '--noEmit', '-p', 'tsconfig.json', ...extraArgs], {
    label: 'typecheck (tsc)',
  });
}

/**
 * 构建 Rspress 时强制关闭持久构建缓存：
 * Rspress 2.2 的 cacheDigest 不含 base，跨根/子路径复用缓存会把 /kb/ 链接写进根产物。
 */
export function runRspressBuild({ skipTypeDoc = false } = {}) {
  runProcess(process.execPath, [rspressBin, 'build'], {
    env: { RSPRESS_PERSISTENT_CACHE: 'false', KB_SKIP_TYPEDOC: skipTypeDoc ? '1' : '0' },
    label: skipTypeDoc ? 'rspress build (skip TypeDoc, reuse existing API docs)' : 'rspress build (RSPRESS_PERSISTENT_CACHE=false)',
  });
}
