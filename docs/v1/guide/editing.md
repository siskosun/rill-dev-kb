---
title: "如何编辑知识库"
description: "AI Agent 用 CLI/Skill、管理员在网页 /admin 在线或本地编辑正文与外部链接的方法，以及各落盘模式与一致性门禁。"
---

## 一、知识库的两类编辑者

本知识库遵循「**Git 源文件唯一权威**」原则：无论是 AI Agent 还是人类管理员，修改都落到同一批仓库源文件（`portal/catalog.json` 和 `docs/v1/**/*.md`），不会使用浏览器 `localStorage` 做「只有自己可见」的假保存。线上生产环境通过飞书登录与管理员权限控制谁能写源文件；纯静态托管站则只读导出。

- **目录、外部链接与主页卡片**：统一由 `portal/catalog.json` 描述。它同时驱动左侧目录树（侧边栏）和主页的分组卡片，改一处两边同步。
- **正文页面**：仍是标准的 Markdown（`docs/v1/<分组目录>/<slug>.md`），AI 和人类都可以直接读。
- **自动生成文件不要手改**：`docs/v1/index.mdx` 和各分组的 `_meta.json` 由脚本根据 `catalog.json` 派生；TypeDoc API 页由 `components/` 源码自动生成。

## 二、AI Agent 怎么编辑

Agent 在仓库根目录使用 CLI 工具 `scripts/portal.mjs`，仓库同时提供专门的 `rill-kb-edit` Skill（位于 `.agents/skills/rill-kb-edit/`，会同步到 `.claude/skills/`）：

```bash
# 1. 查看当前目录分组
node scripts/portal.mjs list

# 2. 新建正文页（--content-file 指向写好的 Markdown 正文文件，避免命令行转义问题）
node scripts/portal.mjs add-page --group guide --slug my-note --title "笔记标题" --emoji "📄" --summary "一句话摘要" --content-file /path/to/body.md

# 3. 更新已有页面的正文或标题摘要
node scripts/portal.mjs update-page --slug my-note --summary "新摘要" --content-file /path/to/body.md

# 4. 添加外部链接（外链只允许 http:// 或 https://，同分组同 URL 自动更新不重复）
node scripts/portal.mjs add-link --group links --title "外部文档" --url "https://example.com" --summary "简介"
```

编辑后运行 `node scripts/portal.mjs check` 快速核对一致性，正式交付前运行 `npm run verify`。

## 三、管理员在网页上怎么编辑

### 方式 0：线上飞书在线管理模式（生产环境 `https://wbgameshelf.dynv6.net/kb/admin`）

访问线上 `/admin` 会自动跳转飞书登录（`https://wbgameshelf.dynv6.net/kb/` 全站也需飞书登录后阅读）。权限规则与试玩台完全一致：

- **谁能编辑（管理员）**：飞书账号的 `open_id` 在服务器 `ADMIN_FEISHU_IDS` 列表内，同时满足：公司内网/VPN 网段（`ALLOWED_CIDRS`）、非手机设备/非手机浏览器（`isMobile` 为假）、IP 在受管电脑网段（`PC_IPS`）内、若配置了 `ADMIN_IPS` 则还需命中 `ADMIN_IPS`。
- **其他已登录员工**：可以正常浏览全部文档、搜索和试玩 Phaser 案例，但在 `/admin` 只看到「普通员工，只读」（或在手机/非 PC 网段看到对应原因），新建/编辑按钮禁用；即使绕过网页直接调用保存 API，后端也会返回 `403`。
- **AI Agent 在线读文档**：普通浏览器 Cookie 不适用 Agent 时，Agent 可用服务器注入的 `KB_AGENT_API_TOKEN` 以 `Authorization: Bearer <token>` 直接读取线上 `.md` 与 `llms.txt`（只读权限，不能通过该 token 写知识库）。Agent 修改知识库请走下方 `portal.mjs` CLI / `rill-kb-edit` Skill 写入 Git 源文件并提交。
- **保存后会发生什么**：点「保存修改」后按钮锁定并显示「保存并构建发布中…」（实测构建发布约 20～40 秒）。后端依次执行：写入源文件与派生文件 → 只暂存并提交 `portal/` 与 `docs/`（不会带入其他仓库文件）→ `git pull --rebase` 并 `git push` 到远端 → 运行完整生产构建（含类型检查、产物断言）→ 构建通过后原子切换 `current` 版本指针。
  - 若构建失败：源文件已保存并提交 Git，但**线上继续显示上一版本**，页面弹窗会明确报错。
  - 若推送远端失败：本地已保存并发布，页面黄色提示中注明推送告警。
  - 发布成功后点页面提示里的「查看新页面」即可看到刚发布的页面；点「刷新本页同步侧边栏」可让当前页左侧目录也立刻刷新。
- **退出登录**：管理页状态卡上有「退出飞书登录」按钮，登出会清除当前飞书身份在知识库的全部会话。

### 方式 1：本机实时编辑模式（本机日常写稿最流畅）

在知识库目录启动开发编辑模式：

```bash
npm run edit:dev
```

它会同时启动：

- Rspress 开发服务器（默认 `http://127.0.0.1:4173`，支持热更新）；
- 本地写入桥（默认 `127.0.0.1:4175`，仅本机回环可访问，防止外部网站跨站写文件）。

打开 `http://127.0.0.1:4173/admin`（或点主页右上「管理 / 编辑页面」按钮，也可点顶部导航「管理」）：

1. 点右上「**+ 新建页面**」：填写标题、分组、slug（小写字母/数字/连字符）、摘要和正文 Markdown；正文框上方有「插入链接行」按钮可直接插入外链语法。保存后会直接写出 `.md` 文件并进入目录。
2. 点「**+ 外部链接**」：选择分组（默认 `外部链接`）、填标题、URL 和简介，保存后同时出现在主页卡片和左侧目录树中。
3. 点列表每行的「**编辑**」：从磁盘源文件回填标题、摘要和正文，修改后保存即覆盖原文件。
4. 保存过程中本地 dev 会自动重载配置/页面（约 1~2 秒），浏览器稍候即可看到新内容；正式对外发布仍需走 Git 提交与 `npm run build`（或 CI）。

安全说明：写入桥只监听 `127.0.0.1`，校验回环 `Host` 与 `Origin`，写操作必须带自定义头 `X-Rill-Editor: 1` 和 `application/json`，单请求上限 512KB，外链协议严格限制为 `http/https`。线上正式服务器**不要**启动它。

如果本地已经自己开了 `npm run dev`，只需单独执行 `npm run edit:bridge` 启动写入桥，管理页会自动检测到它。

### 方式 2：浏览器直接写入本地文件夹（无需启动写入桥）

用桌面 Chrome / Edge 打开管理页，点击「**选择本地仓库文件夹**」授权 `rill-dev-kb` 目录。之后点「保存」会通过浏览器 File System Access API 直接修改该文件夹内的源文件。改完后本地运行 `npm run build`（或保持 `npm run dev` 热更新）即可看到页面更新。

### 方式 3：纯静态只读站（纯静态托管部署时）

当站点只是普通静态文件托管（没有运行 `server/kb-server.mjs`）、也未连接本地写入桥或授权文件夹时，管理页处于「静态只读模式」：

- 表单仍可正常填写，保存后会更新页面下方的列表预览并生成全部变更文件；
- 页面会出现醒目的黄色提示和「**下载文件**」按钮列表，标明每个文件应放回的仓库相对路径（如 `portal/catalog.json`、`docs/v1/guide/xxx.md`）；
- **下载并放回仓库、运行门禁构建后才对所有人可见**——线上静态站本身不接受任何匿名写入，天然防篡改。

注意：纯只读模式下若编辑的是含自定义交互组件（如 `<PlayableDemo>`）的 `.mdx` 页面，回填的是构建后文本，表单会给出黄色提示；这类复杂组件页建议用方式 1（读取原始 `.mdx` 源码）或让 Agent 直接改文件。

## 四、一致性门禁

`npm run verify` 的第 2 步固定执行 `portal.mjs check`，保证：

- `catalog.json` 与主页 `index.mdx`、各分组 `_meta.json` 派生文件完全同步；
- 每个页面项对应的源文件真实存在，且没有同名 `.md` 与 `.mdx` 双份并存；
- 目录组文件夹里没有「存在但没登记进 catalog」的孤儿页面；
- 没有重复的路由或重复的外部链接 URL。
