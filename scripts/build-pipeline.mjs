import fs from 'node:fs';
import path from 'node:path';
import { projectRoot, runNodeScript, runRspressBuild, runTypecheck } from './proc-utils.mjs';
import { resolveKbBuildTarget } from './kb-dirs.ts';

export async function runBuildPipeline({ contentOnly = false } = {}) {
  if (process.env.KB_BUILD_VARIANT === 'public') {
    // 公开变体始终复用完整版已构建好的 demo 与 TypeDoc API 产物，只重跑页面路由与站点索引。
    runNodeScript('scripts/clean-generated.mjs', ['--keep-generated-assets']);
    runRspressBuild({ skipTypeDoc: true });
    const marketOut = path.join(projectRoot, resolveKbBuildTarget().outDir, 'market');
    fs.rmSync(marketOut, { recursive: true, force: true });
    runNodeScript('scripts/check-build.mjs');
    return;
  }
  if (contentOnly) {
    runNodeScript('scripts/clean-generated.mjs', ['--keep-generated-assets']);
    runRspressBuild({ skipTypeDoc: true });
    runNodeScript('scripts/check-build.mjs');
    return;
  }
  runTypecheck();
  runNodeScript('scripts/clean-generated.mjs');
  runNodeScript('scripts/build-demos.mjs');
  runRspressBuild();
  runNodeScript('scripts/check-build.mjs');
}
