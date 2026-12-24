import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build as viteBuild } from 'vite';
import { tscBin, projectRoot, runProcess } from './proc-utils.mjs';

const templatesDir = path.join(projectRoot, 'templates');
const templateIds = fs
  .readdirSync(templatesDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && fs.existsSync(path.join(templatesDir, e.name, 'package.json')))
  .map((e) => e.name)
  .sort();

function parseFrontmatter(mdText) {
  const match = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const out = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

for (const id of templateIds) {
  const dir = path.join(templatesDir, id);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const readmePath = path.join(dir, 'README.md');
  if (!fs.existsSync(readmePath)) throw new Error(`[templates] ${id} 缺少 README.md`);
  const fm = parseFrontmatter(fs.readFileSync(readmePath, 'utf8'));
  const declaredPhaser = pkg.dependencies?.phaser;

  if (fm.phaserVersion !== declaredPhaser) {
    throw new Error(`[templates] ${id} README frontmatter phaserVersion (${fm.phaserVersion}) 与 package.json (${declaredPhaser}) 不一致`);
  }
  if (!['draft', 'verified'].includes(fm.maturity)) {
    throw new Error(`[templates] ${id} maturity 必须是 draft 或 verified（当前 ${fm.maturity}）`);
  }

  // 1. 独立 tsconfig 类型检查（与模板 package.json 的 build 第一步一致）
  runProcess(process.execPath, [tscBin, '--noEmit', '-p', path.join(dir, 'tsconfig.json')], {
    label: `templates/${id} tsc`,
  });

  // 2. 构建到系统临时目录并验证静态产物（不往模板目录留 dist）
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), `rill-tpl-${id}-`));
  try {
    await viteBuild({
      root: dir,
      base: './',
      logLevel: 'warn',
      build: {
        outDir: tmpOut,
        emptyOutDir: true,
        target: 'es2022',
        chunkSizeWarningLimit: 2000,
      },
    });
    const htmlPath = path.join(tmpOut, 'index.html');
    if (!fs.existsSync(htmlPath)) throw new Error(`[templates] ${id} 构建未产出 index.html`);
    const html = fs.readFileSync(htmlPath, 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((m) => m[1]);
    if (refs.length === 0) throw new Error(`[templates] ${id} index.html 无相对资源引用`);
    for (const ref of refs) {
      if (!fs.existsSync(path.join(tmpOut, ref))) {
        throw new Error(`[templates] ${id} 构建产物缺少资源 ${ref}`);
      }
    }
    console.log(`[templates] ${id} 通过 tsc + Vite 构建校验（phaser=${declaredPhaser}, maturity=${fm.maturity}）`);
  } finally {
    try {
      fs.rmSync(tmpOut, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // 临时目录清理失败不影响门禁结论
    }
  }
}

if (templateIds.length === 0) {
  throw new Error('[templates] 未发现任何模板目录');
}
