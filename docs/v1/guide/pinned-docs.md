---
title: "置顶文档"
description: "置顶参考：大模型相处指南（志超版），以及踩坑心得、选品与研发策略、AI 互动玩法工程规范三篇飞书文档。"
---

- [大模型相处指南（志超版）](/guide/llm-guide-zhichao)

- [vibe工程踩坑心得](https://moqipobing.feishu.cn/wiki/BZh5wQzfbiTM1WkJfJRc8DPrn8f)

- [玩吧游戏选品与研发策略](https://moqipobing.feishu.cn/docx/AVCDdfX1zo8PqFxGfrhcdJOwnHz)

- [AI原生互动玩法工程规范](https://moqipobing.feishu.cn/docx/DjuBdftpCogIuaxPsQDcJvE5nu4)

## 接入OneDev的提示词

在 Codex 中配置 OneDev（TOD CLI 与八个官方 Skills）可直接使用下面这段提示词。点击代码块右上角的复制按钮即可一键复制全文，粘贴到 Codex 发送即可：

```text
在当前本机完成 OneDev 的 Codex 客户端配置，使我可以在 Codex 中操作 OneDev 的项目、Issue、PR 和 CI。

目标服务器：https://onedev.wbgameshelf.dynv6.net
官方仓库：https://code.onedev.io/onedev/tod
官方文档：https://docs.onedev.io/tutorials/ai/working-with-tod-and-skills

执行要求：
1. 检测当前系统、架构、TOD 版本和 Codex 技能目录。核对官方最新正式版及服务器兼容性，使用官方来源安装或更新 TOD CLI，确保新终端也能从 PATH 调用。已有正确版本则不重复安装。
2. 在 Codex 用户级目录安装或更新全部官方八个 Skills，保留完整目录及引用文件。优先使用官方推荐的安装方式，失败时从官方仓库复制。不要改变其他 Agent 的配置，不覆盖无关自定义技能。
3. 核验现有 TOD 配置和认证状态。仅复用明确对应目标服务器的有效授权，不读取无关凭据，不误用其他服务器的 Token。
4. 如果尚未认证，使用最少的人工操作完成首次飞书 SSO 登录，并引导我在本地安全配置 OneDev 访问令牌。默认使用满足指定项目操作的最小权限，扩大权限需单独确认。不要要求我将密码或令牌发到对话中，也不要将其输出到工具日志。
5. 除必要的人工身份认证外，自主执行，无需逐步确认。所有 Agent 执行的命令应避免交互卡死；网络、安装和凭据相关操作设置合理超时。遇到失败先诊断并尝试官方替代路径，不擅自关闭 TLS 验证或扩大权限。

验收标准：
- tod version 返回兼容的最新正式版；
- 脱敏核验生效的服务器地址；
- tod get-login-name 成功返回正确用户；
- tod project list 能读取已授权项目；
- 确认八个官方 Skills 均完整安装在 Codex 可识别的目录。

未经授权，不创建或修改业务项目、Issue、PR，不触发构建或部署。完成后汇报版本、安装目录、认证身份、验收结果和剩余限制。若需重启 Codex 才能加载技能，明确说明。
```

## Rill Studio 安装与使用

### 让 Agent 安装

确认你的 OneDev 账号能读取 [WB/Skill](https://onedev.wbgameshelf.dynv6.net/WB/Skill/~files/main/Rill-Studio/README.md)，把下面这段发给 Codex、WorkBuddy 或 Qoder。

```text
用 Git LFS 从 https://onedev.wbgameshelf.dynv6.net/WB/Skill.git 的 main 分支拉取 Rill-Studio。
识别本机系统，为当前 Agent 安装游戏开发组件，跑通 2D 和 3D 样例并报告结果。
```

- **Windows 10/11（x64）** 可用 `Install.cmd -Only game` 安装游戏开发组件。需要完整套件时用 `Install.cmd`。
- **macOS** 可让 Agent 尝试用 Python 安装游戏开发组件，按项目锁文件下载 Mac 依赖。随包离线依赖含 Windows 专用文件，运营工作台仅支持 Windows。Mac 安装尚未实机验证。

样例通过后，新开一个会话。选一种开发流程，把示例玩法换成你的想法。

### 六个功能模块

直接告诉 `$rill-studio` 你想做什么，它会按需调用已安装的组件。上面的游戏开发安装方式包含前五项。需要运营工作台时，可在 Windows 上安装完整套件，或用 `Install.cmd -Only ops` 单独安装。

| 功能模块 | Agent 入口 | 能帮你做什么 |
| --- | --- | --- |
| Rill Studio | `rill-studio` | 把创意做成可玩的第一局，或接着改已有游戏。设计玩法时查阅巴吉度经验，交付时汇总测试结果和待验证项。 |
| 2D 游戏开发 | `rill-phaser-scene` | 制作 2D 场景和关卡，实现触控、计分、存档和重开，打包成可试玩的网页游戏。 |
| 3D 游戏开发 | `rill-3d-game` | 搭建 3D 场景，调试镜头、移动和碰撞，排查手机卡顿，支持正常和市场两种开发流程。 |
| 游戏美术 | `rill-art` | 设计画风，制作角色、场景素材和动效，在同一画面里对比方案，检查玩家能否看清关键变化。 |
| 玩吧 H5 接入与测试 | `wanba-h5-common` | 接入店长入口、报分、分享和埋点，回放操作、联调真机，检查交付包。 |
| Rill LiveOps 运营工作台 | `rill-ops` | 核对飞书需求和配置表，用内置的换期助手预览下期活动，用策划推演台试算榜单、分组和奖励。可在同一任务中切换 AI 自动处理与手动调整，确认后生成交接包。 |

换期助手和策划推演台都能从运营工作台首页直接打开，无需另装。

### 正常游戏开发流程

适合先验证玩法。试玩后在同一会话里说哪里想改，平台接入和埋点按需添加。

```text
用 $rill-studio 走正常游戏开发流程，做一个双人同屏合作接水的小游戏。
测完通关和重开，给我试玩入口、源码和测试结果。
```

### 市场游戏开发流程

以 3D 市场原型为例，先试玩，玩法定稿后再选埋点。可以只选基础项，也可以补充想观察的行为，例如玩家在哪一关退出。

```text
用 $rill-studio 走市场游戏开发流程，做一个单指左右滑动躲障碍的 3D 跑酷原型。
先给我试玩，定稿后让我选埋点，再接店长入口。
```

确认后，Agent 逐项测试埋点，再用实体 Android 手机验收，最后交付独立 H5 包、源码和测试结果。模拟器不能替代真机。
