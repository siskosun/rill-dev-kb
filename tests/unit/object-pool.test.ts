import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectPool } from '../../components/object-pool.ts';

describe('ObjectPool', () => {
  it('预热对象进空闲池，回收后再借出才计真复用', () => {
    let seq = 0;
    const pool = new ObjectPool(() => ({ id: ++seq, vx: 0 }), { initialSize: 3 });
    assert.equal(pool.size, 3);
    assert.equal(pool.freeCount, 3);
    assert.equal(pool.createdTotal, 3);

    const a = pool.acquire();
    const b = pool.acquire();
    assert.ok(a && b);
    assert.notEqual(a.id, b.id);
    assert.equal(pool.reusedTotal, 0);
    assert.equal(pool.createdTotal, 3);
    pool.release(a);
    pool.acquire();
    assert.equal(pool.reusedTotal, 1);
    assert.equal(pool.createdTotal, 3);
  });

  it('release 执行 reset 清理状态，重复回收抛错', () => {
    const pool = new ObjectPool(() => ({ vx: 99 }), { reset: (item) => { item.vx = 0; } });
    const item = pool.acquire();
    assert.ok(item);
    item.vx = 42;
    pool.release(item);
    assert.equal(item.vx, 0);
    assert.throws(() => pool.release(item), /重复回收/);
  });

  it('reset 抛异常时对象仍留在活跃集合，size 与 maxSize 不被突破', () => {
    let shouldFail = true;
    const pool = new ObjectPool(() => ({ id: Math.random() }), {
      maxSize: 2,
      reset: () => {
        if (shouldFail) throw new Error('boom');
      },
    });
    const a = pool.acquire();
    const b = pool.acquire();
    assert.ok(a && b);
    assert.equal(pool.activeCount, 2);

    assert.throws(() => pool.release(a), /boom/);
    assert.equal(pool.size, 2, 'reset 失败后 size 不能凭空减少');
    assert.equal(pool.activeCount, 2, 'reset 失败后对象仍应归属活跃集合');
    assert.equal(pool.acquire(), undefined, 'reset 失败后不能绕过 maxSize 新建对象');

    shouldFail = false;
    pool.release(a);
    assert.equal(pool.size, 2);
    assert.equal(pool.freeCount, 1);
    assert.equal(pool.activeCount, 1);
  });

  it('initialSize 与 maxSize 参数合法性校验', () => {
    assert.throws(() => new ObjectPool(() => ({}), { maxSize: 0 }));
    assert.throws(() => new ObjectPool(() => ({}), { maxSize: 1.5 }));
    assert.throws(() => new ObjectPool(() => ({}), { initialSize: 1.5 }));
    assert.throws(() => new ObjectPool(() => ({}), { initialSize: -1 }));
    const clamped = new ObjectPool(() => ({}), { initialSize: 5, maxSize: 2 });
    assert.equal(clamped.freeCount, 2, 'initialSize 超过 maxSize 时按 maxSize 预热');
  });

  it('达到 maxSize 后返回 undefined，回收后再次可取出', () => {
    const pool = new ObjectPool(() => ({}), { maxSize: 2 });
    const a = pool.acquire();
    const b = pool.acquire();
    assert.ok(a && b);
    assert.equal(pool.acquire(), undefined);
    pool.release(a);
    assert.equal(pool.acquire(), a);
    assert.equal(pool.size, 2);
  });

  it('forEachActive 允许在遍历中回收和借出对象且不跳过快照元素、不陷入无限遍历', () => {
    const pool = new ObjectPool(() => ({ tag: 0 }), { initialSize: 4 });
    for (let i = 0; i < 4; i += 1) pool.acquire();

    const visited = new Set<object>();
    pool.forEachActive((item) => {
      visited.add(item);
      if (pool.activeCount < 6) {
        pool.acquire(); // 模拟遍历过程中补发新对象
      }
      pool.release(item);
    });
    assert.equal(visited.size, 4, '本轮只应访问进入快照时的 4 个对象');
    assert.equal(pool.size, pool.activeCount + pool.freeCount);

    pool.releaseAll();
    assert.equal(pool.activeCount, 0);
  });
});
