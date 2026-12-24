---
title: v2 演进路线
description: Rill v2 在 Phaser 渲染后端、WebGPU 支持与 ECS 架构上的演进计划与验证门槛。
---

# v2 演进路线

## WebGPU 渲染后端评估

v2 计划评估在支持的浏览器上启用 WebGPU 渲染后端，同时保留 WebGL2 回退路径。评估指标包括：

- 大数量精灵批量渲染下的帧时间 P95；
- 着色器编译首次卡顿时间；
- 低端安卓 WebView 对 WebGPU 的覆盖率与驱动稳定性。

## ECS 与组件模型调整

v2 会整理场景对象与纯逻辑组件的边界：可复用算法继续下沉到无渲染依赖的 `components/` 纯 TypeScript 模块中，保证 Node 原生单测不需要启动浏览器环境。
