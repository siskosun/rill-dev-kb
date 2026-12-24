export interface SpawnSpec {
  kind: 'orb' | 'hazard';
  vy: number;
  radius: number;
}

/**
 * 用固定种子生成可复现的下落物序列，便于测试与复盘。
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function nextSpawn(rng: () => number): SpawnSpec {
  const roll = rng();
  const kind = roll < 0.65 ? 'orb' : 'hazard';
  return {
    kind,
    vy: kind === 'orb' ? 180 + rng() * 90 : 240 + rng() * 110,
    radius: kind === 'orb' ? 11 : 13,
  };
}

export function overlaps(
  ax: number,
  ay: number,
  ar: number,
  bx: number,
  by: number,
  br: number,
): boolean {
  const dx = ax - bx;
  const dy = ay - by;
  const r = ar + br;
  return dx * dx + dy * dy <= r * r;
}
