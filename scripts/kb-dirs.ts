import { normalizeKbBase } from './kb-base.ts';

export type KbBuildVariant = 'full' | 'public';

export interface KbBuildTarget {
  base: string;
  outDir: string;
  variant: KbBuildVariant;
}

/**
 * full 变体含市场板块；public 变体从路由、侧边栏、主页卡片、目录 bundle、搜索索引与 llms 中完全剔除市场板块。
 * public 变体写独立 outDir（doc_build_public[_subpath]），保证两个视图产物互不污染。
 */
export function resolveKbBuildTarget(
  rawBase: string | undefined = process.env.KB_BASE,
  rawVariant: string | undefined = process.env.KB_BUILD_VARIANT,
): KbBuildTarget {
  const base = normalizeKbBase(rawBase || '/');
  const variant: KbBuildVariant = rawVariant === 'public' ? 'public' : 'full';
  const outDir =
    variant === 'public'
      ? base !== '/'
        ? 'doc_build_public_subpath'
        : 'doc_build_public'
      : base !== '/'
        ? 'doc_build_subpath'
        : 'doc_build';
  return { base, outDir, variant };
}
