# 标准配置表清单与字段字典

按项目实际裁剪；每张表输出「表头字段字典 + 2–3 条示例行」。所有事件/条件/操作码必须在 `registry.yaml` 中登记，本表只引用其 `code`。

## 1. `player_skill`（角色技能：属性与参数容器）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | 命名空间 `PSK-*` 唯一 | 主键，不编码类型 |
| `owner_type` | enum | 是 | — | HERO / MONSTER / EQUIP / RELIC | 挂载来源 |
| `level_param_table` | string | 是 | — | 参数表引用 | 等级→属性/参数映射 |
| `skill_refs` | list<skill.id> | 是 | [] | 引用 `skill` | 本角色技能挂载的技能列表 |
| `cd_scale` | float | 否 | 1.0 | > 0 | 冷却时间缩放 |
| `version` | string | 是 | — | semver | 引入版本 |

## 2. `skill`（技能：逻辑载体）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `SK-*` 唯一 | 主键 |
| `source` | enum | 是 | — | INIT / REWARD / EQUIP / MONSTER / TREASURE / EVENT | 来源分类（放字段不放 ID） |
| `cast_type` | enum | 是 | — | INSTANT / CHANT / CHANNEL_INTERVAL / CHANNEL_SUSTAIN | 施法类型 |
| `cast_ticks` / `loop_ticks` / `fire_tick` / `recover_ticks` | int | 是 | 0 | ≥ 0，tick | 状态机时长，按 cast_type 选用 |
| `interrupt_policy` | enum | 是 | KEEP_CD | KEEP_CD / RESET_CD | 打断后 CD 处理（全局唯一口径） |
| `cost_type` | enum | 是 | NONE | NONE / CD / ENERGY / CD_AND_ENERGY | 施法限制，**禁止「或/且」二义** |
| `cd_ticks` / `energy_cost` | int | 否 | 0 | ≥ 0 | 配合 cost_type |
| `trigger_node` | enum | 是 | CAST | BATTLE_START / ROUND_START / ON_ACQUIRE / PASSIVE / CAST | 释放节点（替代「技能类型」混用维度） |
| `reconnect_policy` | enum | 是 | IDEMPOTENT_ONCE | IDEMPOTENT_ONCE / REFIRE | 断线重连行为 |
| `cast_effect_id` / `channel_effect_id` / `acquire_effect_id` | effect.id | 否 | — | 引用 `effect` | 三类效果入口 |
| `trigger_ids` | list<trigger.id> | 否 | [] | 引用 `trigger` | 挂载触发器 |
| `max_use_count` | int | 否 | 0 | 0 = 无限 | 使用次数上限 |
| `version` | string | 是 | — | semver | 引入版本 |

## 3. `effect`（最小逻辑单元）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `EF-*` 唯一 | 主键 |
| `op` | enum | 是 | — | 引用 `registry.effect_ops` | 效果操作码 |
| `params` | map | 是 | {} | 由 op 的 signature 定义 | 参数签名与边界见注册表 |
| `target_get_ref` | string | 否 | INHERIT | 引用 `target_get` 或 INHERIT | 目标获取规则 |
| `exec_chance` | int | 否 | 10000 | 0–10000（万分比） | 执行几率 |
| `condition_codes` | list | 否 | [] | 引用 `registry.condition_codes` | 执行条件 |
| `next_effect_id` / `fail_effect_id` | effect.id | 否 | — | 引用 `effect` | 成功/失败分支，禁止环 |
| `failure_policy` | enum | 是 | NOOP_LOG | NOOP_LOG / ERROR | 失败降级 |
| `acceptance_cases` | list | 是 | [] | 用例 ID | 验收用例引用 |

## 4. `sub_skill`（复合载体：子弹/范围/连接/位移）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `SS-*` 唯一 | 主键 |
| `carrier_type` | enum | 是 | — | BULLET / WAVE / LINK / AREA / MOVE | 载体类型（放字段不放 ID 位） |
| `inherit_target_rule` | enum | 是 | INHERIT | INHERIT / ROW_TGT / ANCHOR_POS / NONE | 目标继承显式化 |
| `stack_key` | string | 否 | id | 默认用自身 id | 持续效果叠加键 |
| `max_stack` | int | 否 | 1 | ≥ 1 | 叠加上限 |
| `collision_effect_id` / `arrive_effect_id` / `interval_effect_id` / `end_effect_id` | effect.id | 否 | — | 引用 `effect` | 生命周期各节点效果 |

## 5. `trigger`（触发器）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `TR-*` 唯一 | 主键 |
| `event_code` | enum | 是 | — | 引用 `registry.trigger_events` | 监听事件 |
| `condition_codes` | list | 否 | [] | 引用 `registry.condition_codes` | 触发条件 |
| `modifier_phase` | enum | 否 | — | PRE_HIT / POST_CALC / POST_APPLY | 修改器阶段（仅修改器类） |
| `effect_ids` | list<effect.id> | 是 | [] | 引用 `effect` | 触发执行的效果 |
| `max_depth` / `max_reentry` | int | 否 | 8 / 1 | ≥ 0 | 递归与重入上限（可全局默认） |
| `persist_across_rounds` | bool | 否 | false | — | 是否跨回合保留 |

## 6. `target_get`（正交目标筛选）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `TG-*` 唯一 | 主键 |
| `shape` | enum | 是 | — | FIXED / CIRCLE / RECT / SECTOR / ARC / FIELD_RANDOM / LINK / HATRED / CACHE | 范围形状 |
| `shape_params` | map | 是 | {} | 半径/角度/点数等 | 与 shape 对应 |
| `anchor` | string | 是 | — | caster / target / areaPos / unit0..3 / pos0..3 | 基准变量 |
| `filter` | object | 是 | {} | 阵营×单位类型×职业×攻击类型×存活×免疫标签 | 组合过滤 |
| `sort` | enum | 否 | NONE | 引用 `registry.sort_rules`（纯排序） | 不夹带业务前置条件 |
| `limit` | int | 否 | 0 | ≥ 0，0 = 不限 | 最大数量 |
| `dedup` | bool | 否 | true | — | 是否去重 |
| `fallback_anchor` | enum | 否 | ERROR | CASTER / TARGET / PLAYER / ERROR | 基准失效时显式回退，禁止隐式默认 |
| `cache_policy` | enum | 否 | NONE | NONE / READ / REBUILD | 方向距离缓存 |

## 7. `status`（状态类型：BUFF / DEBUFF / 控制）

| 字段 | 类型 | 必填 | 默认 | 范围/引用 | 说明 |
|---|---|---|---|---|---|
| `id` | string | 是 | — | `ST-*` 唯一 | 主键 |
| `category` | enum | 是 | — | BUFF / DEBUFF / CONTROL / IMMUNITY | 分类 |
| `stack_rule` | enum | 是 | REFRESH | REFRESH / STACK / REPLACE | 同名叠加策略 |
| `max_stack` | int | 否 | 1 | ≥ 1 | 叠加上限，达上限后新来源丢弃 |
| `duration_ticks` / `clear_on_round_end` | int / bool | 否 | 0 / false | — | 时长与回合清除 |
| `互斥列表` `exclusive_with` | list<status.id> | 否 | [] | 引用 `status` | 互斥状态 |
| `on_add_effect_id` / `on_remove_effect_id` | effect.id | 否 | — | 引用 `effect` | 添加/移除效果 |
| `remove_authority` | enum | 是 | SOURCE_BUFF | SOURCE_BUFF / OWNER / SYSTEM | 双向引用单向权威（如护盾） |

## 8. `battle_data_scope`（数据生命周期定义）

| 层 | 字段示例 | 跨回合 | 带出战斗 | 重连策略 |
|---|---|---|---|---|
| `OUT_OF_BATTLE` | 英雄等级、宝石、装备 | — | 是 | 战斗外持久化 |
| `IN_BATTLE_PERSISTENT` | 阵营属性变更、单英雄属性、词条、宝物、导演变量 | 是 | 否 | 幂等键去重 |
| `ROUND_TEMP` | 英雄 BUFF、回合清除 BUFF | 否 | 否 | 回合快照恢复 |

## 示例行（供格式参考）

`skill` 表：

| id | source | cast_type | cost_type | cd_ticks | trigger_node | reconnect_policy | version |
|---|---|---|---|---|---|---|---|
| `SK-10001` | INIT | INSTANT | CD_AND_ENERGY | 900 | CAST | IDEMPOTENT_ONCE | 1.0.0 |
| `SK-10002` | TREASURE | CHANT | CD | 1800 | ROUND_START | IDEMPOTENT_ONCE | 1.1.0 |

`target_get` 表：

| id | shape | anchor | filter | sort | limit | fallback_anchor |
|---|---|---|---|---|---|---|
| `TG-001` | CIRCLE | caster | faction=ENEMY, alive=true | DIST_ASC | 3 | ERROR |
| `TG-002` | CIRCLE | target | faction=ALLY, role=DEFENSE | HP_ASC | 1 | CASTER |

## 裁剪规则

- 单机 / 小项目：可合并 `player_skill` 与 `skill`，保留 ExecutionContext、结算管线、注册表与验收。
- PVP / 帧同步：必须启用 `determinism` 相关字段与 `validate_registry.py` 全套门禁。
- 无单位的弹幕/消除类：删除 `target_get` 的单位过滤，保留 POINT 与形状原语。
