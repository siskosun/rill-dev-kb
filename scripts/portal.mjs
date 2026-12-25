import fs from 'node:fs';
import path from 'node:path';
import { importDirectoryToCatalog } from './import-pages.ts';
import {
  applySavePayload,
  checkPortalConsistency,
  loadCatalog,
  readPageForEditor,
  writeCatalogAndDerived,
} from './portal-store.ts';
import { projectRoot } from './proc-utils.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
    } else positional.push(token);
  }
  return { command: positional[0] || 'help', flags };
}

function readContentFlag(flags) {
  if (typeof flags.content === 'string') return flags.content;
  if (typeof flags['content-file'] === 'string') {
    return fs.readFileSync(String(flags['content-file']), 'utf8');
  }
  if (!process.stdin.isTTY) {
    try {
      const text = fs.readFileSync(0, 'utf8');
      return text.trim() ? text : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === 'list') {
    const catalog = loadCatalog(projectRoot);
    if (flags.json) {
      console.log(JSON.stringify(catalog, null, 2));
      return;
    }
    console.log(`门户: ${catalog.site.title}（${catalog.groups.length} 个分组）`);
    for (const g of catalog.groups) {
      console.log(`\n${g.icon} ${g.title} [${g.id}]${g.dir ? ` dir=${g.dir}` : ' (外链/目录组)'}`);
      for (const item of g.items) {
        if (item.type === 'page') console.log(`  - 页面 ${item.title} | slug=${item.slug} | route=${item.route} | file=${item.file}`);
        else console.log(`  - 外链 ${item.title} | ${item.url} | id=${item.id}`);
      }
    }
    return;
  }

  if (command === 'sync') {
    const catalog = loadCatalog(projectRoot);
    const written = writeCatalogAndDerived(catalog, projectRoot);
    console.log(`[portal] 已同步派生文件: ${written.join(', ')}`);
    return;
  }

  if (command === 'check') {
    const problems = checkPortalConsistency(projectRoot);
    if (problems.length > 0) {
      for (const p of problems) console.error(`[portal] 不一致: ${p}`);
      process.exit(1);
    }
    console.log('[portal] catalog、主页派生文件、_meta.json 与磁盘页面文件完全一致');
    return;
  }

  if (command === 'add-page') {
    const content = readContentFlag(flags) || '## 概述\n\n在这里编写正文内容。\n';
    const result = applySavePayload({
      kind: 'page',
      groupId: String(flags.group || ''),
      slug: String(flags.slug || ''),
      title: String(flags.title || ''),
      emoji: flags.emoji ? String(flags.emoji) : undefined,
      summary: flags.summary ? String(flags.summary) : undefined,
      content,
    }, projectRoot);
    console.log(`[portal] 已写入页面 ${result.item.title} -> ${result.route}`);
    console.log(`[portal] 变更文件: ${result.writtenFiles.join(', ')}`);
    return;
  }

  if (command === 'update-page') {
    const slug = String(flags.slug || '');
    const catalog = loadCatalog(projectRoot);
    const foundGroup = catalog.groups.find((g) => g.items.some((i) => i.type === 'page' && i.slug === slug));
    const groupId = String(flags.group || foundGroup?.id || '');
    const existing = readPageForEditor(groupId, slug, projectRoot);
    const content = readContentFlag(flags) || existing.content;
    const result = applySavePayload({
      kind: 'page',
      groupId,
      slug,
      title: flags.title !== undefined ? String(flags.title) : existing.title,
      emoji: flags.emoji !== undefined ? String(flags.emoji) : existing.emoji,
      summary: flags.summary !== undefined ? String(flags.summary) : existing.summary,
      content,
    }, projectRoot);
    console.log(`[portal] 已更新页面 ${result.item.title} -> ${result.route}`);
    return;
  }

  if (command === 'add-link' || command === 'edit-link') {
    const result = applySavePayload({
      kind: 'link',
      groupId: String(flags.group || 'links'),
      id: flags.id !== undefined ? String(flags.id) : undefined,
      title: String(flags.title || ''),
      url: String(flags.url || ''),
      emoji: flags.emoji ? String(flags.emoji) : undefined,
      summary: flags.summary ? String(flags.summary) : undefined,
    }, projectRoot);
    console.log(`[portal] 已保存外链 ${result.item.title} -> ${result.item.url}`);
    return;
  }

  if (command === 'import') {
    const dryRun = flags['dry-run'] === true || flags['dry-run'] === 'true';
    const partial = flags.partial === true || flags.partial === 'true';
    const result = importDirectoryToCatalog({
      root: flags.root ? path.resolve(String(flags.root)) : projectRoot,
      groupId: flags.group ? String(flags.group) : undefined,
      dir: flags.dir ? String(flags.dir) : undefined,
      partial,
      dryRun,
    });
    if (flags.json) {
      const { catalog, ...rest } = result;
      console.log(JSON.stringify(rest, null, 2));
    } else {
      console.log(`[portal] ${result.message}`);
      for (const item of result.imported) console.log(`  + ${item.title} (${item.slug}) -> ${item.route}`);
      for (const s of result.skipped) console.log(`  ! 跳过 ${s.file}: ${s.reasons.join('；')}`);
      if (result.errors.length > 0 && result.skipped.length === 0) {
        for (const e of result.errors) console.error(`[portal] ${e}`);
      }
      if (result.writtenFiles.length > 0) console.log(`[portal] 变更文件: ${result.writtenFiles.join(', ')}`);
    }
    if (!result.ok) process.exit(1);
    return;
  }

  console.log(`Rill 知识库目录与外部链接管理 CLI（直接写 Git 源文件）：
  node scripts/portal.mjs list [--json]
  node scripts/portal.mjs add-page --group guide --slug my-doc --title "标题" [--emoji 🚀] [--summary 摘要] [--content "正文MD" | --content-file path.md]（也可 stdin 管道输入）
  node scripts/portal.mjs update-page --slug my-doc [--group guide] [--title ...] [--summary ...] [--content ... | --content-file ...]
  node scripts/portal.mjs add-link --group links --title "Phaser 文档" --url "https://phaser.io" [--emoji 🎮] [--summary 简介]
  node scripts/portal.mjs edit-link --id <linkId> --group links --title "..." --url "https://..."
  node scripts/portal.mjs import (--group <groupId或名称> | --dir <分组目录>) [--dry-run] [--partial] [--json] [--root 本地仓库路径]
      批量校验并登记目录下未收录的 .md/.mdx（保留原文件字节、自动同步 catalog 与派生文件、不做 git 操作）。
      默认整批事务（任一文件失败则全不写），--partial 只导入通过项，--dry-run 只预检不写盘。
      注意：线上运行中的服务器仓库请勿手工执行写模式 import，请调用 POST /kb/api/agent/import 或 /kb/api/admin/import。
  node scripts/portal.mjs sync     重新由 catalog.json 生成主页 index.mdx 与各目录 _meta.json
  node scripts/portal.mjs check    校验 catalog 与磁盘文件一致（npm run verify 内置执行）`);
}

main().catch((error) => {
  console.error(`[portal] 失败: ${error.message}`);
  process.exit(1);
});
