import { existsSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { projectRoot } from './proc-utils.mjs';
import { resolveKbBuildTarget } from './kb-dirs.ts';

/**
 * 原子改名移出旧目录后，再尽力删除：
 * 1. 对构建来说目标路径立即为空，绝不残留旧产物造成假绿；
 * 2. 在带「批量删除文件数阈值」保护的沙箱里，后续 rm 被拦截也只产生警告，不阻断构建。
 */
function retireDirectory(absPath) {
  if (!existsSync(absPath)) return false;
  const trashPath = path.join(
    projectRoot,
    `.kb-trash-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  renameSync(absPath, trashPath);
  try {
    rmSync(trashPath, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    console.warn(`[clean-generated] 旧目录已移出构建路径，临时副本 ${path.basename(trashPath)} 稍后清理（被拦截不影响构建）: ${error.message}`);
  }
  return true;
}

const { outDir } = resolveKbBuildTarget();
const keepAssets = process.argv.includes('--keep-generated-assets');
const targets = keepAssets ? [outDir] : ['docs/v1/api', 'docs/public/demos', outDir];

const retired = [];
for (const rel of targets) {
  if (retireDirectory(path.join(projectRoot, rel))) retired.push(rel);
}
console.log(`[clean-generated] 已原子移出旧生成目录: ${retired.join(', ') || '(无旧目录)'}`);
