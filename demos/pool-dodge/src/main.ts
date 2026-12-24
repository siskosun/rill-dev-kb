import Phaser from 'phaser';
import { ObjectPool } from '../../../components/object-pool.ts';
import { CooldownGate } from '../../../components/cooldown-gate.ts';
import { createSeededRng, nextSpawn, overlaps, type SpawnSpec } from './logic.ts';

interface FallingBody {
  spec: SpawnSpec;
  shape: Phaser.GameObjects.Arc;
  vy: number;
}

const WIDTH = 960;
const HEIGHT = 540;

class PoolDodgeScene extends Phaser.Scene {
  #pool!: ObjectPool<FallingBody>;
  #spawnGate = new CooldownGate({ intervalMs: 360 });
  #rng = createSeededRng(20261224);
  #player!: Phaser.GameObjects.Rectangle;
  #hud!: Phaser.GameObjects.Text;
  #scoreText!: Phaser.GameObjects.Text;
  #cursors!: Phaser.Types.Input.Keyboard.CursorKeys;
  #spaceKey!: Phaser.Input.Keyboard.Key;
  #rKey!: Phaser.Input.Keyboard.Key;
  #lastScoreStr = '';
  #lastHudStr = '';
  #score = 0;
  #lives = 3;
  #paused = false;
  #frames = 0;
  #demoState: Record<string, unknown> = {};

  create() {
    this.cameras.main.setBackgroundColor('#0f172a');
    this.#pool = new ObjectPool<FallingBody>(
      () => ({
        spec: { kind: 'orb', vy: 200, radius: 11 },
        shape: this.add.circle(0, 0, 11, 0x34d399).setVisible(false),
        vy: 0,
      }),
      {
        initialSize: 12,
        maxSize: 60,
        reset: (body) => {
          body.shape.setVisible(false);
          body.shape.setPosition(-100, -100);
          body.vy = 0;
        },
      },
    );

    this.#player = this.add.rectangle(WIDTH / 2, HEIGHT - 56, 34, 24, 0x38bdf8).setStrokeStyle(2, 0xe0f2fe);
    const zhFont = { fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif' };
    this.#scoreText = this.add.text(18, 14, '', { ...zhFont, fontSize: '20px', color: '#f8fafc' });
    this.#hud = this.add.text(18, HEIGHT - 34, '', { fontFamily: 'Consolas, monospace', fontSize: '14px', color: '#94a3b8' });
    this.add.text(WIDTH - 18, 14, '方向键 / 鼠标拖动：移动   空格：暂停   R：重开', {
      ...zhFont,
      fontSize: '14px',
      color: '#cbd5e1',
    }).setOrigin(1, 0);

    this.#cursors = this.input.keyboard!.createCursorKeys();
    this.#spaceKey = this.input.keyboard!.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE);
    this.#rKey = this.input.keyboard!.addKey(Phaser.Input.Keyboard.KeyCodes.R);

    this.input.on('pointermove', (pointer: Phaser.Input.Pointer) => {
      if (pointer.isDown) {
        this.#player.x = Phaser.Math.Clamp(pointer.x, 24, WIDTH - 24);
        this.#player.y = Phaser.Math.Clamp(pointer.y, 40, HEIGHT - 40);
      }
    });
    (window as unknown as { __RILL_DEMO_STATE__: Record<string, unknown> }).__RILL_DEMO_STATE__ = this.#demoState;
  }

  update(time: number, deltaMs: number) {
    this.#frames += 1;
    const dt = Math.min(deltaMs, 50) / 1000;

    if (Phaser.Input.Keyboard.JustDown(this.#rKey)) {
      this.#restart();
    }
    if (Phaser.Input.Keyboard.JustDown(this.#spaceKey)) {
      this.#paused = !this.#paused;
    }

    if (!this.#paused && this.#lives > 0) {
      const speed = 440;
      if (this.#cursors.left.isDown) this.#player.x -= speed * dt;
      if (this.#cursors.right.isDown) this.#player.x += speed * dt;
      if (this.#cursors.up.isDown) this.#player.y -= speed * dt;
      if (this.#cursors.down.isDown) this.#player.y += speed * dt;
      this.#player.x = Phaser.Math.Clamp(this.#player.x, 24, WIDTH - 24);
      this.#player.y = Phaser.Math.Clamp(this.#player.y, 40, HEIGHT - 40);

      if (this.#spawnGate.tryTrigger(time)) {
        this.#spawnOne();
      }

      this.#pool.forEachActive((body) => {
        body.shape.y += body.vy * dt;
        if (overlaps(body.shape.x, body.shape.y, body.spec.radius, this.#player.x, this.#player.y, 18)) {
          if (body.spec.kind === 'orb') {
            this.#score += 10;
          } else {
            this.#lives = Math.max(0, this.#lives - 1);
          }
          this.#pool.release(body);
          return;
        }
        if (body.shape.y > HEIGHT + 30) {
          this.#pool.release(body);
        }
      });
    }

    const stateLabel = this.#lives === 0 ? '  [游戏结束，按 R 重开]' : this.#paused ? '  [已暂停]' : '';
    const scoreStr = `得分 ${this.#score}    生命 ${this.#lives}${stateLabel}`;
    if (scoreStr !== this.#lastScoreStr) {
      this.#scoreText.setText(scoreStr);
      this.#lastScoreStr = scoreStr;
    }
    const hudStr = `ObjectPool  活跃: ${this.#pool.activeCount}  空闲: ${this.#pool.freeCount}  累计新建: ${this.#pool.createdTotal}  累计复用: ${this.#pool.reusedTotal}`;
    if (hudStr !== this.#lastHudStr) {
      this.#hud.setText(hudStr);
      this.#lastHudStr = hudStr;
    }

    this.#demoState.frames = this.#frames;
    this.#demoState.score = this.#score;
    this.#demoState.lives = this.#lives;
    this.#demoState.playerX = this.#player.x;
    this.#demoState.playerY = this.#player.y;
    this.#demoState.createdTotal = this.#pool.createdTotal;
    this.#demoState.reusedTotal = this.#pool.reusedTotal;
    this.#demoState.activeCount = this.#pool.activeCount;
  }

  #spawnOne() {
    const spec = nextSpawn(this.#rng);
    const body = this.#pool.acquire();
    if (!body) return;
    body.spec = spec;
    body.vy = spec.vy;
    body.shape.setRadius(spec.radius);
    body.shape.setFillStyle(spec.kind === 'orb' ? 0x34d399 : 0xf87171);
    body.shape.setPosition(30 + this.#rng() * (WIDTH - 60), -20).setVisible(true);
  }

  #restart() {
    this.#pool.releaseAll();
    this.#score = 0;
    this.#lives = 3;
    this.#paused = false;
    this.#player.setPosition(WIDTH / 2, HEIGHT - 56);
    this.#rng = createSeededRng(20261224);
    this.#spawnGate.reset();
  }
}

const config: Phaser.Types.Core.GameConfig = {
  type: Phaser.AUTO,
  parent: 'game-container',
  width: WIDTH,
  height: HEIGHT,
  backgroundColor: '#0f172a',
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [PoolDodgeScene],
};

new Phaser.Game(config);
