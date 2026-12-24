import Phaser from 'phaser';

export class GameScene extends Phaser.Scene {
  constructor() {
    super('GameScene');
  }

  create() {
    this.cameras.main.setBackgroundColor('#0f172a');
    this.add.text(480, 270, 'Rill · Phaser 4 模板就绪', {
      fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif',
      fontSize: '28px',
      color: '#e2e8f0',
    }).setOrigin(0.5);
  }
}
