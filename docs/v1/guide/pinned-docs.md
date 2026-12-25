---
title: "置顶文档"
description: "置顶参考：大模型相处指南（志超版），以及踩坑心得、选品与研发策略、AI 互动玩法工程规范三篇飞书文档。"
---

- [大模型相处指南（志超版）](/guide/llm-guide-zhichao)

- [vibe工程踩坑心得](https://moqipobing.feishu.cn/wiki/BZh5wQzfbiTM1WkJfJRc8DPrn8f)

- [玩吧游戏选品与研发策略](https://moqipobing.feishu.cn/docx/AVCDdfX1zo8PqFxGfrhcdJOwnHz)

- [AI原生互动玩法工程规范](https://moqipobing.feishu.cn/docx/DjuBdftpCogIuaxPsQDcJvE5nu4)

## 接入OpeDev的提示词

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
