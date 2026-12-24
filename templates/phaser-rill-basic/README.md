---
id: phaser-rill-basic
title: Rill Phaser 基础游戏模板
phaserVersion: 4.3.0
tags: [starter, phaser4, typescript]
maturity: verified
---

# Rill Phaser 基础游戏模板

最小可运行的 Rill（Phaser 4.3.0 + TypeScript 5.9.3 + Vite 8.4.6）游戏工程模板。`maturity: verified` 由知识库 `npm run verify` 中的 `check-templates` 自动门禁保障（每次门禁都会对该模板执行独立的 `tsc --noEmit` 类型检查和 Vite 生产构建，构建到临时目录、不往模板目录留 `dist`）。

## 使用方式

1. 复制本目录到独立游戏目录（删除 `README.md` 顶部的 frontmatter 元数据段），执行 `npm install && npm run dev` 启动开发服务器。
2. 独立执行 `npm run build` 会先跑 `tsc --noEmit` 类型检查再产出 `dist/`。
3. 接入知识库可玩展示时：把本模板源码整理到知识库的 `demos/<slug>/`（`index.html` 引用 `./src/main.ts`），构建脚本会自动发现所有带 `index.html` 的 `demos/<slug>/` 目录，以 `base: './'` 构建输出到 `docs/public/demos/<slug>/`（产物路径在站点 URL 下对应 `${base}demos/<slug>/index.html`）。无需修改构建脚本里的硬编码列表。
