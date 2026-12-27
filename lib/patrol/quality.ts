/**
 * 画质档位解析（纯函数，无 three 依赖，便于冒烟测试直接 import）
 */

export type QualityTier = 'low' | 'medium' | 'high';

export const TIERS: readonly QualityTier[] = ['low', 'medium', 'high'];

/** 解析 `?tier=low|medium|high`（大小写与非法值一律忽略，便于发现拼错） */
export function parseTierOverride(search: string): QualityTier | null {
  const v = new URLSearchParams(search).get('tier');
  return v !== null && (TIERS as readonly string[]).includes(v) ? (v as QualityTier) : null;
}
