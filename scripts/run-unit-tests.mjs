import fs from 'node:fs';
import path from 'node:path';
import { projectRoot, runProcess } from './proc-utils.mjs';

// 显式枚举 .test.ts / .test.mjs 文件传给 node --test：
// 避开 Node 22 下目录参数被当作模块路径解析的问题，也不依赖 shell 展开 glob（Windows cmd 不展开）。
const unitDir = path.join(projectRoot, 'tests', 'unit');
const files = fs
  .readdirSync(unitDir)
  .filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.posix.join('tests/unit', f));

if (files.length === 0) {
  throw new Error('[unit-test] tests/unit/ 下没有找到 .test.ts / .test.mjs 测试文件');
}

console.log(`[unit-test] 执行 ${files.length} 个测试文件: ${files.join(', ')}`);
runProcess(process.execPath, ['--test', ...files], { label: 'node --test (unit)' });
