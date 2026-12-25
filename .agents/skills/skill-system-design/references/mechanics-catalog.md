# 可复用机制目录

按「本期实现 / 预留字段 / 明确不做」三档选配。每个机制给出标准语义与必须定义的边界，设计时直接引用并补齐项目参数。

---

## 1. 效果原语（Effect Ops）

| op | 标准语义 | 必须定义的边界 |
|---|---|---|
| `DAMAGE_NORMAL` | 对目标单位造成基于系数/属性的伤害 | 目标非 UNIT 时降级；元素/标签、暴击、免疫、护盾扣减顺序；`canCrit`、`followUp` |
| `HEAL` | 治疗 | `受治疗增益` 是否生效（如 `heal_type=0/1`）、溢出处理、对无敌/死亡单位 |
| `ADD_STATUS` | 添加 BUFF/DEBUFF/控制 | 叠加规则、上限、互斥、刷新时间、施加者死亡时是否移除 |
| `REMOVE_STATUS` | 移除指定状态 | 按 ID / 按标签 / 按数量；移除触发的连锁 |
| `MODIFY_ATTR` | 属性变更（全局/阵营/单体） | 生效范围、合法性（全局技能是否允许调用）、上报与重连幂等 |
| `ADD_SHIELD` | 添加护盾（直接 / 通过 BUFF） | 扣减顺序、归零处理、BUFF 与护盾的单向权威 |
| `TARGET_GET` | 按正交规则获取目标并写入上下文变量 | 空结果行为、缓存策略、回退基准 |
| `SPAWN_SUBSKILL` | 生成子弹/范围/连接/位移载体 | 目标继承规则、并发上限、碰撞与终点计算 |
| `MODIFY_VAR` | 修改上下文数值变量（`pubNum*`） | 初值、上下限、跨回合是否保留 |
| `DISPATCH_EVENT` | 主动派发自定义事件 | 递归深度、重入上限 |
| `SCRIPT_HOOK` | 受限脚本插槽 | 沙箱、禁止直接改他人单位状态、版本管理 |

## 2. 子技能载体（SubSkill Carriers）

| 载体 | 标准语义 | 边界 |
|---|---|---|
| `BULLET` | 弹道飞行，命中/穿透/溅射后执行效果 | 目标移动时追踪策略、目标死亡时是否继续飞向原点、穿透去重 |
| `WAVE` | 冲击波/追踪波，可链接目标 | 是否存储链接目标、衍生子波的目标继承（显式 `inherit_target_rule`） |
| `LINK` | 连接多个单位，共享或传递效果 | 连接建立/断裂条件、断开时效果移除 |
| `AREA` | 持续范围魔法 | 进入/离开范围的效果、同名叠加键、范围结束与 BUFF 移除的防重入 |
| `MOVE` | 闪现 / 冲锋 | 闪现隐藏模型与无敌期、冲锋是否无敌/可被控制打断、路径追踪目标位移、碰撞效果、超时终止是否触发到达效果 |

## 3. 施法状态机（Cast Types）

| 类型 | 阶段 | 打断规则 | 打断后 |
|---|---|---|---|
| `INSTANT` 瞬发 | cast → fire(tick) → recover | cast 阶段可打断 | 统一 `interrupt_policy`（KEEP_CD / RESET_CD）+ `GLOBAL_ACTION_GAP_TICKS` |
| `CHANT` 吟唱 | cast → loop → fire → recover | cast + loop + 释放前可打断 | 中断后不播放后半段动作，进入受控 |
| `CHANNEL_INTERVAL` 引导-间隔 | cast → loop（每 X tick 触发一次）→ recover | cast + loop 可打断 | 已触发间隔效果保留，后续不再触发 |
| `CHANNEL_SUSTAIN` 引导-持续 | cast → loop（维持持续性魔法）→ recover | cast + loop 可打断 | 持续性魔法同步中断；魔法时长 = 引导时长或显式配置 |

补充定义：`攻速` 作用于 `attackIntervalTicks` 与 `castTicks` 的公式、取整规则与下限；所有时长用 `tick`，禁止出现裸「帧」。

## 4. 状态类型（Status）

| 状态 | 标准语义 | 关键边界 |
|---|---|---|
| `TAUNT` 嘲讽 | 只普攻、不放技能，以施加者为最高仇恨目标 | 不可被多单位同时嘲讽；后施加者是否移除前者由配置决定；施加者死亡时解除 |
| `SILENCE` 沉默 | 不能使用非普攻主动技能 | 施法中被沉默则中断且进入 CD；是否影响回合技能/被动 |
| `CHARM` 魅惑 | 仅以最近友方为仇恨目标并普攻，不放技能 | 打断施法；阵营判定是否临时切换 |
| `FEAR` 恐惧 | 不攻击不放技能，在自身范围内随机移动 | 随机种子与移动路径、撞墙处理 |
| `INVULNERABLE` 无敌 | 完全免伤、负面状态无法添加 | 是否清除已有负面、是否互斥负面、是否可被友方增益 |
| `IMMUNE_TAG` 标签免疫 | 免疫某类伤害/控制标签 | 与「无视任何免疫」类效果的优先级 |

## 5. 事件目录（Trigger Events）

- 战斗生命周期：`BATTLE_START` / `BATTLE_END` / `ROUND_START` / `ROUND_END`
- 伤害与治疗：`DAMAGE_START` / `DAMAGE_END` / `HEAL_START` / `HEAL_END` / `SHIELD_ABSORB`
- 施法与技能：`CAST_START` / `CAST_FIRE` / `CAST_INTERRUPT` / `SKILL_ACQUIRE` / `SKILL_REPLACE_BASIC`
- 弹道与范围：`BULLET_HIT` / `BULLET_DESTROY` / `AREA_ENTER` / `AREA_LEAVE`
- 状态：`STATUS_ADD` / `STATUS_REMOVE` / `STATUS_EXPIRE`
- 单位：`UNIT_SPAWN` / `UNIT_DEATH` / `UNIT_DYING` / `UNIT_LEVEL_UP` / `HERO_DRAW`
- 判定：`DODGE_SUCCESS` / `BLOCK_SUCCESS` / `CRIT_TRIGGER`

所有事件参数由注册表统一生成 `EventPayload`，至少包含 `caster / owner / source / target / targetPos / eventDamage / eventStatusId / eventLevel / eventRoundResult`。**禁止**不同事件表写出互相矛盾的字段说明。

## 6. 条件码目录（Condition Codes，版本化）

- 单位属性：`UNIT_TYPE_IS/NOT`、`UNIT_ROLE_IS/NOT`、`UNIT_ATTACK_TYPE_IS`、`UNIT_FACTION_IS`、`UNIT_HAS_IMMUNITY_TAG`
- 战斗上下文：`BATTLE_TYPE_IS/NOT`、`ROUND_IS`、`WAVE_BETWEEN`、`ALLY_UNIT_COUNT`、`ENEMY_TYPE_COUNT`、`TREASURE_COUNT`
- 历史与统计：`PREV_ROUND_RESULT`、`PREV_ROUND_KILL_COUNT`、`SKILL_USE_COUNT`
- 比较与逻辑：`PARAM_COMPARE`（基于 `vars.num`）、`AND` / `OR` / `NOT`

**铁律**：码位全局唯一，废弃只标 `deprecated_version`，永不复用；枚举值改号必须提供迁移映射。

## 7. 扩展机制（按品类选配）

| 机制 | 适用场景 | 设计要点 |
|---|---|---|
| 仇恨系统 | 塔防 / 自动战斗 | 仇恨范围、警戒范围、重建触发条件；文字与流程图必须同源；嘲讽/魅惑覆盖规则 |
| 刚体碰撞与寻路 | 实时战场 | 碰撞体形状与半径缩放、占位阻挡、寻路到可攻击位置与射程联动 |
| 导演单位 | 宝物/局内事件/过程触发 | 阵营归属、不可被敌方选中、是否承载跨回合变量（二选一，禁止同时存 BUFF 与变量两套） |
| 能量点 + 回合技能 | 回合/波次构筑 | `cost_type` 明确 CD/能量/两者；回合技能走 `trigger_node=ROUND_START`，不混进「技能类型」 |
| 护盾系统 | 通用 | BUFF 添加护盾、扣减顺序、归零与 BUFF 移除的单向权威、同名叠加刷新 vs 叠值 |
| 宝物/词条 | Roguelike | 获得/移除时对应技能是否继续释放、生效回合数放技能表、回合清除字段放 BUFF 表 |

## 8. 选配输出格式

```markdown
| 机制 | 分类 | 本期决策 | 理由 | 预留字段 | 必须定义的边界 |
|---|---|---|---|---|---|
| 嘲讽 | 状态 | 本期实现 | 防御型技能必需 | exclusive_with | 施加者死亡解除、多重嘲讽覆盖 |
| 位移 | 子技能 | 预留字段 | 二期做冲锋 | carrier_type | 是否无敌、路径追踪、超时行为 |
| 帧同步 | 网络 | 明确不做 | 本项目为弱联网 PVE | — | — |
```
