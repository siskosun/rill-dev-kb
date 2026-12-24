import fs from 'node:fs';
import path from 'node:path';
import { build as viteBuild } from 'vite';
import { listDemoSlugs } from './demo-slugs.mjs';
import { projectRoot } from './proc-utils.mjs';

const slugs = listDemoSlugs(projectRoot);

for (const slug of slugs) {
  const demoDir = path.join(projectRoot, 'demos', slug);
  const outDir = path.join(projectRoot, 'docs', 'public', 'demos', slug);
  // 先构建到全新临时目录再替换，避免空目录半截产物留在 public 下
  const stagingDir = `${outDir}.staging-${process.pid}`;
  fs.rmSync(stagingDir, { recursive: true, force: true });
  try {
    await viteBuild({
      root: demoDir,
      base: './',
      logLevel: 'info',
      build: {
        outDir: stagingDir,
        emptyOutDir: true,
        target: 'es2022',
        chunkSizeWarningLimit: 2000,
      },
    });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, outDir);
    console.log(`[build-demos] ${slug} -> docs/public/demos/${slug}/`);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
