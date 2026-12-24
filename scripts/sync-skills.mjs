import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const srcRoot = path.join(root, '.agents', 'skills');
const destRoot = path.join(root, '.claude', 'skills');
const checkOnly = process.argv.includes('--check');

const names = readdirSync(srcRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

function collectFiles(dir, baseDir = dir) {
  if (!existsSync(dir)) return new Map();
  const out = new Map();
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      for (const [rel, content] of collectFiles(full, baseDir)) out.set(rel, content);
    } else {
      out.set(path.relative(baseDir, full).split(path.sep).join('/'), readFileSync(full));
    }
  }
  return out;
}

let errors = 0;
for (const name of names) {
  const skillFile = path.join(srcRoot, name, 'SKILL.md');
  if (!existsSync(skillFile)) {
    console.error(`[skills] 缺少 SKILL.md: ${name}`);
    errors += 1;
    continue;
  }
  const text = readFileSync(skillFile, 'utf8');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    console.error(`[skills] ${name} 缺少 YAML frontmatter`);
    errors += 1;
    continue;
  }
  const fm = match[1];
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  const fmName = nameMatch?.[1].trim();
  if (fmName !== name) {
    console.error(`[skills] frontmatter name (${fmName}) 与目录名 (${name}) 不一致`);
    errors += 1;
  }
  if (!descMatch || descMatch[1].trim().length < 10) {
    console.error(`[skills] ${name} 的 description 缺失或过短`);
    errors += 1;
  }
}

if (errors > 0) process.exit(1);

if (checkOnly) {
  // 全目录递归双向比对：覆盖 SKILL.md、references/、scripts/ 等所有附属文件，并拦截孤儿目录/多余文件
  const srcFiles = collectFiles(srcRoot);
  const destFiles = collectFiles(destRoot);

  for (const rel of srcFiles.keys()) {
    if (!destFiles.has(rel)) {
      console.error(`[skills] .claude/skills 缺少文件: ${rel}`);
      errors += 1;
    } else if (!srcFiles.get(rel).equals(destFiles.get(rel))) {
      console.error(`[skills] .claude/skills 文件内容不同步: ${rel}（请运行 npm run sync:skills）`);
      errors += 1;
    }
  }
  for (const rel of destFiles.keys()) {
    if (!srcFiles.has(rel)) {
      console.error(`[skills] .claude/skills 存在多余/孤儿文件（源目录已删除）: ${rel}`);
      errors += 1;
    }
  }
  if (errors > 0) process.exit(1);
  console.log(`[skills] 校验通过：${names.length} 个 Skill frontmatter 合法，.claude/skills 全目录 ${srcFiles.size} 个文件双向一致`);
} else {
  if (existsSync(destRoot)) rmSync(destRoot, { recursive: true, force: true });
  cpSync(srcRoot, destRoot, { recursive: true });
  console.log(`[skills] 已全目录同步 ${names.length} 个 Skill 到 .claude/skills/（含 references/scripts）`);
}
