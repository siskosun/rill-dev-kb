---
title: "如何编辑知识库"
description: "Agent 改 Git 源文件/CLI、管理员用 /admin 编辑页面与外链的简要说明。"
---

## 原则

所有修改都落到 Git 仓库（`siskosun/rill-dev-kb`）的源文件里，网页本身不是数据源：

- **目录与外部链接**：由 `portal/catalog.json` 统一维护（自动同步左侧目录树和主页卡片）。
- **页面正文**：存放在 `docs/v1/<分组目录>/<slug>.md`。
- **不要手改**自动派生的 `docs/v1/index.mdx` 和各分组 `_meta.json`。

## AI Agent 编辑（推荐）

只要 Agent 有该 Git 仓库的写权限，就可以直接按仓库 `AGENTS.md` 和 `rill-kb-edit` Skill 修改上述源文件，或者用 CLI 写入：

```bash
# 新建页面（先把正文存成 body.md，用 --content-file 传入）
node scripts/portal.mjs add-page --group guide --slug my-note --title "页面标题" --content-file body.md

# 更新已有页面的正文或摘要
node scripts/portal.mjs update-page --slug my-note --content-file body.md --summary "新摘要"

# 添加外部链接（仅允许 http/https）
node scripts/portal.mjs add-link --group links --title "文档名称" --url "https://example.com"
```

保存后先跑 `node scripts/portal.mjs check` 核对目录一致性，提交推送前跑 `npm run verify`。推到 GitHub `main` 后，按 `deploy/online-server.md` 同步发布到线上（管理员下一次网页保存也会自动合并并构建发布）。

**线上只读拉取**：Agent 不带浏览器 Cookie 时，可用服务器配置的 `KB_AGENT_API_TOKEN` 以 `Authorization: Bearer <token>` 直接读取线上每页的 `.md` 和 `llms.txt`（只读，不能用于写接口）。

### 没有 GitHub 权限时：用「Agent 编辑令牌」

只要你是网页管理员（在内网电脑浏览器登录管理页 /admin），点上方「Agent 编辑令牌 → 管理 Agent 令牌 → 生成令牌」，把令牌或「一键复制：令牌 + 给 Agent 的说明」直接交给你的 Agent 即可。Agent 带 Authorization: Bearer <令牌> 调用线上 /api/agent/save 就能独立保存并自动发布，不需要 GitHub 权限、也不需要开着浏览器；令牌过期、被吊销或你被移出管理员名单后会立即失效。

## 管理员网页编辑

直接打开线上管理页 `/admin`：在 `ADMIN_FEISHU_IDS` 名单内、且使用公司内网电脑浏览器的管理员，可以新建/编辑页面正文和添加外部链接。点「保存修改」后正文/外链会走快速构建（通常约 5～10 秒）并立即切换线上版本，GitHub 在后台自动提交同步（无需等待；若涉及代码/组件变更则自动走完整门禁构建）。其他登录员工和手机端只读。
