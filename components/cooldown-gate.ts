/**
 * CooldownGate 构造参数。
 */
export interface CooldownGateOptions {
  /** 两次触发之间的最小间隔（毫秒），必须大于等于 0。 */
  intervalMs: number;
}

/**
 * 技能冷却与发射节流器。基于外部传入的逻辑时钟，便于确定性单元测试。
 */
export class CooldownGate {
  readonly #intervalMs: number;
  #lastTriggerAt: number | null = null;

  constructor(options: CooldownGateOptions) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs < 0) {
      throw new Error('intervalMs 必须是大于等于 0 的有限数值');
    }
    this.#intervalMs = options.intervalMs;
  }

  /**
   * 尝试触发。冷却已结束则记录本次时间并返回 true，否则返回 false。
   * 时钟回拨（nowMs 小于上次触发时间）视为仍在冷却中；nowMs 非有限数值时抛错，拒绝污染内部时钟状态。
   * @param nowMs 当前逻辑时钟（毫秒），必须为有限数值
   */
  tryTrigger(nowMs: number): boolean {
    assertFiniteClock(nowMs);
    if (this.#lastTriggerAt === null || nowMs - this.#lastTriggerAt >= this.#intervalMs) {
      this.#lastTriggerAt = nowMs;
      return true;
    }
    return false;
  }

  /** 剩余冷却毫秒数，始终在 [0, intervalMs] 区间内（立即可以触发时返回 0）。 */
  remainingMs(nowMs: number): number {
    assertFiniteClock(nowMs);
    if (this.#lastTriggerAt === null) return 0;
    const remaining = this.#intervalMs - (nowMs - this.#lastTriggerAt);
    return Math.min(this.#intervalMs, Math.max(0, remaining));
  }

  /** 重置冷却状态，通常在场景重启或角色复活时调用。 */
  reset(): void {
    this.#lastTriggerAt = null;
  }
}

function assertFiniteClock(nowMs: number): void {
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowMs 必须是有限数值（不能为 NaN 或 Infinity）');
  }
}
