import fs from 'node:fs';
import path from 'node:path';
import {
  projectRoot,
  runNodeScript,
  runTypecheck,
  runRspressBuild,
  runProcess,
} from './proc-utils.mjs';

function runEnv(kbBaseValue, fn, variantValue = '') {
  const prev = process.env.KB_BASE;
  const prevVariant = process.env.KB_BUILD_VARIANT;
  if (kbBaseValue === undefined || kbBaseValue === '') delete process.env.KB_BASE;
  else process.env.KB_BASE = kbBaseValue;
  if (variantValue === undefined || variantValue === '') delete process.env.KB_BUILD_VARIANT;
  else process.env.KB_BUILD_VARIANT = variantValue;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.KB_BASE;
    else process.env.KB_BASE = prev;
    if (prevVariant === undefined) delete process.env.KB_BUILD_VARIANT;
    else process.env.KB_BUILD_VARIANT = prevVariant;
  }
}

function retireDir(absPath) {
  if (!fs.existsSync(absPath)) return;
  const trash = path.join(projectRoot, `.kb-trash-final-${process.pid}-${Math.random().toString(36).slice(2, 6)}`);
  fs.renameSync(absPath, trash);
  try {
    fs.rmSync(trash, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    console.warn(`[verify] 临时目录 ${path.basename(trash)} 已移出工作区使用路径，残留副本可手动删除`);
  }
}

function buildAndCheckFor(kbBaseValue) {
  runEnv(kbBaseValue, () => {
    runNodeScript('scripts/clean-generated.mjs');
    runNodeScript('scripts/build-demos.mjs');
    runRspressBuild();
    runNodeScript('scripts/check-build.mjs');
  });
}

function runSearchTests(kbBaseValue) {
  runEnv(kbBaseValue, () => {
    runProcess(process.execPath, ['--test', path.join(projectRoot, 'tests/search/search.test.mjs')], {
      label: `search regression (KB_BASE=${kbBaseValue || '/'})`,
    });
  });
}

try {
  console.log('=== [1/10] Skills 全目录同步与 frontmatter 校验 ===');
  runNodeScript('scripts/sync-skills.mjs', ['--check']);

  console.log('=== [2/10] 门户 catalog、派生文件与磁盘页面一致性校验 ===');
  runNodeScript('scripts/portal.mjs', ['check']);

  console.log('=== [3/10] 游戏模板 tsc + Vite 构建校验 ===');
  runNodeScript('scripts/check-templates.mjs');

  console.log('=== [4/10] 全仓库 tsc 类型检查 ===');
  runTypecheck();

  console.log('=== [5/10] 组件与门户逻辑单元测试 ===');
  runNodeScript('scripts/run-unit-tests.mjs');

  console.log('=== [6/10] 根路径构建 + 产物断言 + 搜索回归 ===');
  buildAndCheckFor('');
  runSearchTests('');

  console.log('=== [7/10] 子路径（/kb/）构建 + 产物断言 + 搜索回归 ===');
  buildAndCheckFor('kb');
  runSearchTests('kb');

  console.log('=== [8/10] 公开无市场变体构建（/kb/）+ 零泄漏断言 + 无市场搜索回归 ===');
  runEnv('kb', () => {
    runNodeScript('scripts/clean-generated.mjs', ['--keep-generated-assets']);
    runRspressBuild({ skipTypeDoc: true });
    const marketOut = path.join(projectRoot, 'doc_build_public_subpath', 'market');
    if (fs.existsSync(marketOut)) fs.rmSync(marketOut, { recursive: true, force: true });
    runNodeScript('scripts/check-build.mjs');
    runProcess(process.execPath, ['--test', path.join(projectRoot, 'tests/search/public-search.test.mjs')], {
      label: 'public variant search regression',
    });
  }, 'public');

  console.log('=== [9/10] 恢复干净根路径构建产物（供本地 preview 使用） ===');
  buildAndCheckFor('');

  console.log('=== [10/10] 清理子路径与公开变体验证产物目录 ===');
  retireDir(path.join(projectRoot, 'doc_build_subpath'));
  retireDir(path.join(projectRoot, 'doc_build_public_subpath'));

  console.log('[verify] 全部门禁步骤通过');
} catch (error) {
  console.error(`[verify] 门禁失败: ${error.message}`);
  process.exit(1);
}
