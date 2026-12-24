import Phaser from 'phaser';
import { ObjectPool } from '../../../components/object-pool.ts';

const WIDTH = 960;
const HEIGHT = 540;
const LEVELS = [600, 1200, 2400];
const LIFE_SECONDS = 1.2;

interface Bullet {
  rect: Phaser.GameObjects.Rectangle;
  vx: number;
  vy: number;
  age: number;
}

class PoolStressScene extends Phaser.Scene {
  #pool!: ObjectPool<Bullet>;
  #leftActive: Bullet[] = [];
  #leftAllocatedTotal = 0;
  #levelIndex = 1;
  #leftCarry = 0;
  #rightCarry = 0;
  #hudLeft!: Phaser.GameObjects.Text;
  #hudRight!: Phaser.GameObjects.Text;
  #topText!: Phaser.GameObjects.Text;
  #lastTopStr = '';
  #lastLeftStr = '';
  #lastRightStr = '';
  #demoState: Record<string, unknown> = {};

  create() {
    this.cameras.main.setBackgroundColor('#0b1220');
    this.#pool = new ObjectPool<Bullet>(
      () => ({
        rect: this.add.rectangle(0, 0, 6, 14, 0xa78bfa).setVisible(false),
        vx: 0,
        vy: 0,
        age: 0,
      }),
      {
        initialSize: 200,
        maxSize: 3000,
        reset: (b) => {
          b.rect.setVisible(false);
          b.age = 0;
          b.vx = 0;
          b.vy = 0;
        },
      },
    );

    this.add.rectangle(WIDTH / 2, HEIGHT / 2, 2, HEIGHT, 0x334155);
    const font = { fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif' };
    this.#topText = this.add.text(20, 14, '', { ...font, fontSize: '18px', color: '#f8fafc' });
    this.#hudLeft = this.add.text(24, 52, '', { ...font, fontSize: '15px', color: '#fca5a5' });
    this.#hudRight = this.add.text(WIDTH / 2 + 24, 52, '', { ...font, fontSize: '15px', color: '#86efac' });

    this.input.keyboard!.on('keydown-ONE', () => { this.#levelIndex = 0; });
    this.input.keyboard!.on('keydown-TWO', () => { this.#levelIndex = 1; });
    this.input.keyboard!.on('keydown-THREE', () => { this.#levelIndex = 2; });
    this.input.keyboard!.on('keydown-R', () => this.#reset());
    (window as unknown as { __RILL_DEMO_STATE__: Record<string, unknown> }).__RILL_DEMO_STATE__ = this.#demoState;
  }

  update(_time: number, deltaMs: number) {
    const dt = Math.min(deltaMs, 50) / 1000;
    const rate = LEVELS[this.#levelIndex];

    // 左半屏：每次发射直接新建对象，到期销毁引用（演示无池分配开销）
    this.#leftCarry += rate * dt;
    while (this.#leftCarry >= 1) {
      this.#leftCarry -= 1;
      const bullet: Bullet = {
        rect: this.add.rectangle(40 + Math.random() * (WIDTH / 2 - 80), 130, 5, 12, 0xf87171),
        vx: (Math.random() - 0.5) * 60,
        vy: 220 + Math.random() * 160,
        age: 0,
      };
      this.#leftActive.push(bullet);
      this.#leftAllocatedTotal += 1;
    }
    for (let i = this.#leftActive.length - 1; i >= 0; i -= 1) {
      const b = this.#leftActive[i];
      b.age += dt;
      b.rect.x += b.vx * dt;
      b.rect.y += b.vy * dt;
      if (b.age >= LIFE_SECONDS) {
        b.rect.destroy();
        this.#leftActive.splice(i, 1);
      }
    }

    // 右半屏：同样发射强度，从 ObjectPool 获取与回收
    this.#rightCarry += rate * dt;
    while (this.#rightCarry >= 1) {
      this.#rightCarry -= 1;
      const b = this.#pool.acquire();
      if (!b) continue;
      b.age = 0;
      b.vx = (Math.random() - 0.5) * 60;
      b.vy = 220 + Math.random() * 160;
      b.rect.setPosition(WIDTH / 2 + 40 + Math.random() * (WIDTH / 2 - 80), 130).setVisible(true);
    }
    this.#pool.forEachActive((b) => {
      b.age += dt;
      b.rect.x += b.vx * dt;
      b.rect.y += b.vy * dt;
      if (b.age >= LIFE_SECONDS) {
        this.#pool.release(b);
      }
    });

    const topStr = `发射速率 ${rate} 发/秒（按 1 / 2 / 3 切换档位，R 清零重测）   FPS: ${Math.round(this.game.loop.actualFps)}`;
    if (topStr !== this.#lastTopStr) {
      this.#topText.setText(topStr);
      this.#lastTopStr = topStr;
    }
    const leftStr = `左：不用对象池\n累计实例化对象：${this.#leftAllocatedTotal}\n当前存活对象：${this.#leftActive.length}\n说明：每个子弹到期都要新建 + 销毁渲染对象`;
    if (leftStr !== this.#lastLeftStr) {
      this.#hudLeft.setText(leftStr);
      this.#lastLeftStr = leftStr;
    }
    const rightStr = `右：用 ObjectPool 复用\n累计实例化对象：${this.#pool.createdTotal}（稳态不再持续增长）\n累计复用次数：${this.#pool.reusedTotal}\n当前活跃 / 空闲：${this.#pool.activeCount} / ${this.#pool.freeCount}`;
    if (rightStr !== this.#lastRightStr) {
      this.#hudRight.setText(rightStr);
      this.#lastRightStr = rightStr;
    }

    this.#demoState.levelIndex = this.#levelIndex;
    this.#demoState.fps = this.game.loop.actualFps;
    this.#demoState.leftAllocatedTotal = this.#leftAllocatedTotal;
    this.#demoState.leftActive = this.#leftActive.length;
    this.#demoState.rightCreatedTotal = this.#pool.createdTotal;
    this.#demoState.rightReusedTotal = this.#pool.reusedTotal;
    this.#demoState.rightActive = this.#pool.activeCount;
  }

  #reset() {
    for (const b of this.#leftActive) b.rect.destroy();
    this.#leftActive = [];
    this.#leftAllocatedTotal = 0;
    this.#leftCarry = 0;
    this.#rightCarry = 0;
    this.#pool.releaseAll();
  }
}

const config: Phaser.Types.Core.GameConfig = {
  type: Phaser.AUTO,
  parent: 'game-container',
  width: WIDTH,
  height: HEIGHT,
  backgroundColor: '#0b1220',
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [PoolStressScene],
};

new Phaser.Game(config);
