# 《<项目名> 技能系统设计规范》v<版本号>

> 设计日期：YYYY-MM-DD ｜ 状态：草案 / 评审中 / 已定稿
> 关联注册表：`<项目>-registry.yaml` ｜ 字段字典：`<项目>-schema.md` ｜ 验收用例：`<项目>-acceptance.md`

## 1. 需求契约与假设表

| 项 | 结论 | 来源（用户确认 / 假设） |
|---|---|---|
| 品类形态 | | |
| 战斗结构 | | |
| 网络模型 | | |
| 时间模型（逻辑帧率） | | |
| 单位模型 | | |
| 配置规模与载体 | | |
| 团队结构 | | |
| 扩展预期 | | |

**待确认清单**：`<TBD>` 占位项汇总与确认责任人。

## 2. 架构决策记录

| 编号 | 决策点 | 选择 | 理由 | 放弃方案 | 代价/约束 |
|---|---|---|---|---|---|
| D1 | 对象分层粒度 | | | | |
| D2 | ID 策略 | | | | |
| D3 | 效果粒度 | | | | |
| D4 | 施法状态机 | | | | |
| D5 | 目标模型 | | | | |
| D6 | 事件与触发器 | | | | |
| D7 | 结算权威与确定性 | | | | |
| D8 | 配置驱动 vs 脚本 | | | | |

## 3. 对象模型与 ExecutionContext

### 3.1 对象职责表

| 对象 | 职责 | 拥有 | 禁止 | 引用方向 |
|---|---|---|---|---|
| PlayerSkill | | | | |
| Skill | | | | |
| Effect | | | | |
| SubSkill | | | | |
| Trigger | | | | |

### 3.2 执行上下文

```ts
interface ExecutionContext {
  battleId: number; round: number; tick: number;
  caster: Unit; owner: Unit; source: Unit;
  target: Unit | null; targetPos: Vec2;
  skill: SkillRef; playerSkill: PlayerSkillRef; effect: EffectRef; trigger?: TriggerRef;
  vars: { unit: (Unit | null)[]; pos: (Vec2 | null)[]; num: number[] };
  event?: EventPayload;
  rng: SeededRng;
}
```

### 3.3 目标二元性与继承规则

- 目标类型：`UNIT` / `POINT`
- 单向兼容：…
- 继承与改写顺序：…

## 4. 核心不变量

### 4.1 施法状态机

| 施法类型 | 阶段 | 关键帧 | 可打断阶段 | 打断后处理 | 时长字段 |
|---|---|---|---|---|---|
| INSTANT | | | | | |
| CHANT | | | | | |
| CHANNEL_INTERVAL | | | | | |
| CHANNEL_SUSTAIN | | | | | |

攻速公式与取整规则：…
命名常量：`GLOBAL_ACTION_GAP_TICKS = <TBD>`、`LOGIC_TPS = <TBD>`

### 4.2 目标筛选正交模型

`shape / anchor / filter / sort / limit / fallbackAnchor` 六字段，禁止重复入口；排序枚举不夹带业务前置条件。

### 4.3 结算管线

```
命中判定 → 闪避 → 格挡 → 元素/标签修正 → 基础伤害计算 → 暴击
→ 修改器合并（覆盖 > 叠加；判断用阶段快照值；暴击最后结算）
→ 护盾扣减 → 生命扣减 → 濒死（可选救回窗口） → 死亡 → 事件派发
```

- 修改器阶段：`pre_hit / post_calc / post_apply`
- 合并公式：…
- 递归上限 `MAX_TRIGGER_DEPTH = <TBD>`，重入上限 `MAX_REENTRY = <TBD>`
- 修改器冲突优先级：…

### 4.4 数据生命周期

| 层 | 内容 | 跨回合 | 带出战斗 | 重连策略 |
|---|---|---|---|---|
| 局外养成 | | — | 是 | |
| 局内半永久 | | 是 | 否 | |
| 回合内临时 | | 否 | 否 | |

双向引用单向权威：…

### 4.5 确定性与重连幂等

- 逻辑帧率与 tick 换算：…
- 随机：`SeededRng(battleSeed, entityId, eventSeq)`，随机流隔离：…
- 幂等键：`(battleId, round, ownerId, skillId, effectId, triggerId, seq)`
- 上报与重试：…

## 5. 版本化注册表

见 `<项目>-registry.yaml`，由 `scripts/validate_registry.py` 校验。

## 6. 配置表字段字典与示例行

见 `<项目>-schema.md`（基于 `references/table-schema.md` 裁剪）。

## 7. 机制目录选型

| 机制 | 分类 | 本期决策 | 理由 | 预留字段 | 必须定义的边界 |
|---|---|---|---|---|---|
| | | 本期实现 / 预留字段 / 明确不做 | | | |

## 8. 验收用例与自检

- 验收用例清单：见 `<项目>-acceptance.md`
- 注册表校验结果：`<PASS/FAIL + 摘要>`
- `combat-design-audit` 自审结果：`<P0 已修 / P1 取舍说明>`

## 9. 开放性风险清单

| 风险 | 影响 | 缓解方案 | 责任人 |
|---|---|---|---|
| | | | |
