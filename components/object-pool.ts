/**
 * ObjectPool 的配置项。
 */
export interface ObjectPoolOptions<T> {
  /** 预热时预先放入空闲池的对象数量（非负整数，超过 maxSize 时按 maxSize 截断），默认 0。 */
  initialSize?: number;
  /**
   * 池中最多允许存在的对象总数（活跃 + 空闲）。
   * 达到上限后 acquire 返回 undefined，由调用方决定跳过生成或走降级逻辑。
   * 必须为正整数；不传表示不设硬上限。
   */
  maxSize?: number;
  /** 对象回收入池时调用的重置函数，用于清理速度、透明度等运行时状态。 */
  reset?: (item: T) => void;
}

/**
 * 通用对象池，用于弹幕、粒子、掉落物等高频创建销毁的 Phaser 游戏对象复用。
 *
 * 与 Phaser 场景对象解耦：池本身不依赖 DOM 或 WebGL，可直接在 Node 中做单元测试。
 */
export class ObjectPool<T extends object> {
  readonly #factory: () => T;
  readonly #options: ObjectPoolOptions<T>;
  readonly #free: T[] = [];
  readonly #active = new Set<T>();
  readonly #recycled = new WeakSet<T>();
  readonly #scratch: T[] = [];
  #createdTotal = 0;
  #reusedTotal = 0;

  /**
   * 创建对象池。若指定了 initialSize，会立即调用 factory 预热对象到空闲列表。
   * @param factory 创建新对象的工厂函数
   * @param options 池容量与重置策略
   */
  constructor(factory: () => T, options: ObjectPoolOptions<T> = {}) {
    if (options.maxSize !== undefined && (!Number.isInteger(options.maxSize) || options.maxSize <= 0)) {
      throw new Error('maxSize 必须是正整数');
    }
    if (options.initialSize !== undefined && (!Number.isInteger(options.initialSize) || options.initialSize < 0)) {
      throw new Error('initialSize 必须是非负整数');
    }
    this.#factory = factory;
    this.#options = options;
    const initial = Math.min(options.initialSize ?? 0, options.maxSize ?? Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < initial; i += 1) {
      this.#free.push(this.#createOne());
    }
  }

  /** 取出一个对象。达到 maxSize 且无空闲对象时返回 undefined。 */
  acquire(): T | undefined {
    const pooled = this.#free.pop();
    if (pooled !== undefined) {
      this.#active.add(pooled);
      if (this.#recycled.has(pooled)) {
        this.#reusedTotal += 1;
      }
      return pooled;
    }
    if (this.#options.maxSize !== undefined && this.#totalCount() >= this.#options.maxSize) {
      return undefined;
    }
    const item = this.#createOne();
    this.#active.add(item);
    return item;
  }

  /**
   * 回收对象：先执行 reset 清理状态，再从活跃集合移入空闲列表。
   * 若 reset 抛异常，对象仍留在活跃集合中（size 与容量占用不变），错误向上抛出。
   * 重复回收同一个未激活对象属于调用错误，会抛出异常以便尽早暴露生命周期 bug。
   */
  release(item: T): void {
    if (!this.#active.has(item)) {
      throw new Error('尝试回收一个不属于活跃集合的对象（重复回收或未从本池取出）');
    }
    this.#options.reset?.(item);
    this.#active.delete(item);
    this.#recycled.add(item);
    this.#free.push(item);
  }

  /** 回收当前所有活跃对象（复用内部缓冲区，不产生临时数组分配）。 */
  releaseAll(): void {
    this.#fillScratch();
    try {
      for (const item of this.#scratch) {
        this.release(item);
      }
    } finally {
      this.#scratch.length = 0;
    }
  }

  /**
   * 按快照遍历当前活跃对象，允许在回调里安全调用 release 或 acquire（不影响本轮后续快照元素）。
   * 内部复用同一个快照缓冲区、无每帧数组分配；同一池的 visitor 回调内请勿重入调用 forEachActive / releaseAll。
   * @param visitor 对每个活跃对象执行的回调
   */
  forEachActive(visitor: (item: T) => void): void {
    this.#fillScratch();
    try {
      for (const item of this.#scratch) {
        visitor(item);
      }
    } finally {
      this.#scratch.length = 0;
    }
  }

  /** 当前借出未归还的对象数量。 */
  get activeCount(): number {
    return this.#active.size;
  }

  /** 当前空闲可立即复用的对象数量。 */
  get freeCount(): number {
    return this.#free.length;
  }

  /** 池内对象总数（活跃 + 空闲），等于历史上未销毁存活的对象总数上界。 */
  get size(): number {
    return this.#totalCount();
  }

  /** 历史上工厂函数累计创建的对象总数（不含复用）。 */
  get createdTotal(): number {
    return this.#createdTotal;
  }

  /** 对象被回收后再次被取出的累计次数（预热后尚未使用过的首次借出不计入复用）。 */
  get reusedTotal(): number {
    return this.#reusedTotal;
  }

  #fillScratch(): void {
    this.#scratch.length = 0;
    for (const item of this.#active) {
      this.#scratch.push(item);
    }
  }

  #totalCount(): number {
    return this.#active.size + this.#free.length;
  }

  #createOne(): T {
    const item = this.#factory();
    this.#createdTotal += 1;
    return item;
  }
}
