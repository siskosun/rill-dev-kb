---
name: rill-phaser-scene
description: 在 Rill 知识库或游戏中新建 Phaser 4 + TypeScript 场景、玩法 demo 或对象池模块时使用。规定目录位置、对象池/冷却组件复用、单测与文档嵌入流程。
---

# Rill Phaser 场景与示例开发规范

当需要新增游戏场景、可玩 demo 或复用组件时按以下步骤执行：

1. 先读根目录 `AGENTS.md` 确认目录职责与命令。
2. 判断产出类型：
   - 纯逻辑能力（池化、冷却、数值计算、碰撞判定）：放 `components/<name>.ts`，不 import `phaser`，必须配 `tests/unit/<name>.test.ts` 单测。
   - 可玩交互示例：放 `demos/<slug>/`（`index.html` + `src/main.ts`），优先复用 `components/` 已有模块。
3. Phaser 场景要求：
   - 使用 `Phaser.Scale.FIT` + `CENTER_BOTH` 适配容器；
   - 无外部美术素材时用 `this.add.circle` / `this.add.rectangle` 等程序化绘制，避免文档站嵌入时出现 404 资源；
   - 中文字体栈写 `'"Microsoft YaHei", "PingFang SC", sans-serif'`；
   - 文本 HUD 只在文本内容变化时调用 `setText`（先比较缓存字符串）；对象生命周期清理在 `shutdown` 时释放，高频生成物使用 `ObjectPool`。
4. 自测前阅读同目录 `references/scene-checklist.md` 逐项核对。
5. 如需在网页可玩：构建脚本会**自动发现**所有带 `index.html` 的 `demos/<slug>/` 目录（无需修改任何 slug 列表脚本），在对应 `.mdx` 中通过 `<PlayableDemo>` 嵌入；同时在正文写明玩法说明和源码路径，保证纯 Markdown 读者与 AI 也能理解案例。键盘焦点在 iframe 内时页面级 `Ctrl+K` 不生效，需在文档中提示读者点击画布外恢复。

详细检查清单见同目录 `references/scene-checklist.md`。
