---
title: AGENTS.md 与 Skills
description: AI Agent 如何在 Rill 知识库中自动发现 AGENTS.md 与 Skills，目录约定、Windows 同步脚本与 Skills over MCP 边界说明。
---

# AGENTS.md 与 Skills

知识库除了服务浏览器前的人，还直接服务在本仓库工作的 AI 编码助手（Kimi Code、Codex、Claude Code 等）。

## AGENTS.md

根目录 `AGENTS.md` 写项目结构、命令、生成目录边界和测试规则：

- Kimi Code 与 Codex 会直接读取项目 `AGENTS.md`。
- Claude Code 只有在无 `CLAUDE.md` 时才默认读取 `AGENTS.md`（且需较新版本）。本仓库当前**未内置 `CLAUDE.md`**；如果团队混用 Claude Code，可自行在根目录添加一个仅含 `@AGENTS.md` 一行的 `CLAUDE.md` 统一入口，无需重复维护两份规则。
- Codex 对单文件/拼接上下文有默认大小上限（32 KiB），因此 `AGENTS.md` 保持精简（只写规则与导航，不写长篇教程），详细说明链到 `docs/`。

## Skills 存放位置

遵循开放 Agent Skills 规范：`SKILL.md` 目录形式的 frontmatter 必须显式提供 `name`（等于目录名）和 `description`（写清做什么、什么时候触发）。

仓库内的存放约定：

- **唯一编辑源**：`.agents/skills/<name>/SKILL.md`。Codex 和 Kimi Code 会自动扫描 `.agents/skills/`。
- **Claude Code 副本**：`.claude/skills/<name>/`。Claude Code 默认扫描 `.claude/skills/`。由于 Windows 开发者创建目录软链常受权限限制，本仓库不依赖软链，而是提交由 `npm run sync:skills` **全目录复制**出的同步副本（含 `references/` 等附属文件），并用 `npm run check:skills` 双向比对所有文件内容与孤儿文件，防止只改一边或漏同步子文件。
- **为什么不放裸 `skills/` 目录**：开放规范本身不规定扫描路径，放在非标准目录下的 Skill 不会被客户端自动加载。

## 什么时候才需要 MCP

Skills 负责「教 AI 怎么做、按什么规范做」，MCP 负责「给 AI 提供可调用的工具和数据连接」：

- 开发者已经在本机 clone 了这个 Git 仓库时，AI 直接用内置的文件检索（Grep/Glob）和终端运行测试即可，**不需要 MCP 搜索服务**。
- 只有当调用方无法直接 clone 仓库（例如网页端机器人或跨仓库远程检索）时，才考虑额外部署只读检索接口。

## 编辑知识库页面与外部链接

本仓库内置专门的 `rill-kb-edit` Skill 和 `node scripts/portal.mjs` CLI，Agent 用它们写入 `portal/catalog.json` 与正文 Markdown，会自动同步侧边栏与主页目录；人类管理员则可以打开管理页 `/admin`（本机运行 `npm run edit:dev` 时支持点保存直接写入源文件并热更新）。完整操作说明见 [如何编辑知识库](/guide/editing)。
