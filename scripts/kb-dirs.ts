import { normalizeKbBase } from './kb-base.ts';

export interface KbBuildTarget {
  base: string;
  outDir: string;
}

/**
 * 根构建（KB_BASE 为空或 '/'）写 doc_build，子路径构建写 doc_build_subpath。
 * 所有脚本、配置与测试统一从这里取映射，避免各写一份导致检查错目录。
 */
export function resolveKbBuildTarget(rawBase: string | undefined = process.env.KB_BASE): KbBuildTarget {
  const base = normalizeKbBase(rawBase || '/');
  return {
    base,
    outDir: base !== '/' ? 'doc_build_subpath' : 'doc_build',
  };
}
