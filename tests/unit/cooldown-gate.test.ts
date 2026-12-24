import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CooldownGate } from '../../components/cooldown-gate.ts';

describe('CooldownGate', () => {
  it('按逻辑时钟节流触发并正确报告剩余冷却', () => {
    const gate = new CooldownGate({ intervalMs: 200 });
    assert.equal(gate.tryTrigger(1000), true);
    assert.equal(gate.tryTrigger(1150), false);
    assert.equal(gate.remainingMs(1150), 50);
    assert.equal(gate.tryTrigger(1200), true);
  });

  it('reset 后立即恢复可触发状态', () => {
    const gate = new CooldownGate({ intervalMs: 500 });
    assert.equal(gate.tryTrigger(0), true);
    gate.reset();
    assert.equal(gate.tryTrigger(10), true);
  });

  it('拒绝 NaN / Infinity 时钟且不污染已有冷却状态', () => {
    const gate = new CooldownGate({ intervalMs: 100 });
    for (const bad of [NaN, Infinity, -Infinity]) {
      assert.throws(() => gate.tryTrigger(bad));
      assert.throws(() => gate.remainingMs(bad));
    }
    assert.equal(gate.tryTrigger(1000), true);
    assert.throws(() => gate.tryTrigger(NaN));
    assert.equal(gate.tryTrigger(1050), false, '非法调用后原有冷却计时仍然有效');
    assert.equal(gate.tryTrigger(1100), true);
  });

  it('时钟回拨时 remainingMs 不超过 intervalMs 且保持冷却语义', () => {
    const gate = new CooldownGate({ intervalMs: 100 });
    assert.equal(gate.tryTrigger(1000), true);
    assert.equal(gate.remainingMs(900), 100, '时钟回拨时剩余冷却夹紧到 intervalMs 上限');
    assert.equal(gate.tryTrigger(900), false);
    assert.equal(gate.remainingMs(1200), 0);
  });
});
