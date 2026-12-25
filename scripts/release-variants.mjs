import fs from 'node:fs';
import path from 'node:path';

export function variantOutDirName(basePath, variant) {
  const b = String(basePath || '').trim().replace(/^\/+|\/+$/g, '');
  if (variant === 'public') return b ? 'doc_build_public_subpath' : 'doc_build_public';
  return b ? 'doc_build_subpath' : 'doc_build';
}

export function isReleaseDirValid(dir) {
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    return (
      fs.existsSync(path.join(dir, 'index.html')) ||
      fs.existsSync(path.join(dir, 'market', 'index.html')) ||
      fs.existsSync(path.join(dir, 'public', 'index.html'))
    );
  } catch {
    return false;
  }
}

export function resolveVariantRootFromRelease(releaseAbsDir, variant) {
  const sub = variant === 'public' ? 'public' : 'market';
  const candidate = path.join(releaseAbsDir, sub);
  try {
    if (fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'index.html'))) {
      return fs.realpathSync(candidate);
    }
  } catch {
    // 回退到扁平布局
  }
  return fs.realpathSync(releaseAbsDir);
}

/**
 * 依次构建完整版（market）与无市场公开版（public），并组装到 stagingDir/{market,public}。
 * 必须先跑完整版再跑公开版：公开版复用完整版生成的 demos 与 TypeDoc API 产物。
 * execNode(args, env, timeoutMs) 返回 { code, durationMs, stdout, stderr }。
 */
export async function buildDualVariantArtifacts(execNode, opts) {
  const { repoDir, nodeBin, basePath, fullContentOnly, timeoutMs, stagingDir } = opts;
  const baseEnv = {
    KB_BASE: basePath || '/',
    RSPRESS_PERSISTENT_CACHE: 'false',
    NODE_OPTIONS: '--max-old-space-size=1024',
    PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH || ''}`,
  };
  const results = [];

  const fullArgs = [path.join(repoDir, 'scripts', 'run-build.mjs')];
  if (fullContentOnly) fullArgs.push('--content-only');
  const fullRes = await execNode(fullArgs, { ...baseEnv, KB_BUILD_VARIANT: 'full' }, timeoutMs);
  results.push({ variant: 'full', ...fullRes });
  if (fullRes.code !== 0) {
    return { ok: false, failedVariant: 'full', results, durationMs: results.reduce((s, r) => s + (r.durationMs || 0), 0) };
  }

  const pubArgs = [path.join(repoDir, 'scripts', 'run-build.mjs')];
  const pubRes = await execNode(pubArgs, { ...baseEnv, KB_BUILD_VARIANT: 'public' }, timeoutMs);
  results.push({ variant: 'public', ...pubRes });
  if (pubRes.code !== 0) {
    return { ok: false, failedVariant: 'public', results, durationMs: results.reduce((s, r) => s + (r.durationMs || 0), 0) };
  }

  const marketSrc = path.join(repoDir, variantOutDirName(basePath, 'full'));
  const publicSrc = path.join(repoDir, variantOutDirName(basePath, 'public'));
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.cpSync(marketSrc, path.join(stagingDir, 'market'), { recursive: true });
  fs.cpSync(publicSrc, path.join(stagingDir, 'public'), { recursive: true });

  return { ok: true, results, durationMs: results.reduce((s, r) => s + (r.durationMs || 0), 0) };
}
