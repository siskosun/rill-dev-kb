# Phaser Demo 入库自检清单

- [ ] `npm run typecheck` 无类型错误（Phaser 类型配置通过，无隐式 any）
- [ ] 无网络外部贴图/音频强依赖，首屏直接可玩
- [ ] 鼠标拖动文案与实现一致（说移动就同时更新 x/y）；重开键复位全部关键状态
- [ ] HUD 文本只在字符串变化时调用 `setText`
- [ ] 高频对象使用 `ObjectPool`（`forEachActive` 支持回调内安全 `release`/`acquire`）或说明不用池的原因
- [ ] 文档页 `.md` 纯文本版仍包含完整玩法说明与直达 demo 的链接
- [ ] `npm run build` 成功且产物断言通过：`docs/public/demos/<slug>/index.html` 存在、引用 `./assets/...` 相对资源、文档 `.md` 里的 demo 链接带正确 base 前缀
- [ ] 新增 slug 无需改脚本（`scripts/demo-slugs.mjs` 自动扫描 `demos/*/index.html`）
