---
name: rill-component-doc-sync
description: 修改 components/ 下的 TypeScript 组件或补充可复用组件文档时使用。同步 TSDoc 注释、单测、TypeDoc 生成文档与 Rspress 示例引用，避免文档和代码双份漂移。
---

# Rill 组件与文档同步流程

当新增或修改 `components/` 中的组件时使用本 Skill：

1. **注释即契约**：为类、公开方法和参数补齐中文 TSDoc（`/** ... */`）。Rspress 通过 `@rspress/plugin-typedoc` 自动提取生成 `docs/v1/api/` 下的 Markdown 页面。
2. **单测同步**：在 `tests/unit/` 用 `node:test` + `node:assert/strict` 编写确定性单测（逻辑时钟用参数传入，不在纯逻辑里直接读 `Date.now()`）。`ObjectPool` 重点测容量上限、回收/reset 抛错保护和遍历增删；`CooldownGate` 重点测非法时钟与回拨边界。运行 `npm test`。
3. **文档引用源码**：在 `docs/v1/components/` 对应 `.mdx` 中引用源码：
   ````
   ```ts file="<root>/components/<name>.ts"
   ```
   ````
   不要把实现手抄进正文代码块。解释原理时写「输入输出、复杂度、边界条件、常见误用」，与代码注释分工。正文若提到某组件目录的侧边栏分组名，必须与 `rspress.config.ts` 的 `themeConfig.sidebar` 实际标题一致。
4. **检查生成产物边界**：
   - `docs/v1/api/`、`docs/public/demos/`、`doc_build/`、`doc_build_subpath/` 均为生成目录，不进 Git、不手工改。
   - 完整跑 `npm run verify`（Skills 全目录校验 → 模板构建校验 → `tsc` → 单测 → 根构建与全路由断言及搜索回归 → `/kb/` 子路径构建与断言及搜索回归 → 恢复干净根产物）。
5. 如果新增了 Skill 内容，只改 `.agents/skills/`，然后运行 `npm run sync:skills` 全目录同步到 `.claude/skills/`（`npm run check:skills` 会比对 `references/` 等全部附属文件与孤儿目录）。
