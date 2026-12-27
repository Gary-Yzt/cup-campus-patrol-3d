/**
 * 场地贴图装配：红旗操场（跑道）+ 观赏池广场 + 东校球场/运动场
 *
 * 数据：public/data/campuses/venue_textures.json
 *   - 键为 venue id（obb 映射）/ "pond_plaza"（广场，rect 1:1 映射）
 *
 * 注意（Gate 5 修的 bug）：rect 模式不止广场一个（东校 G3D-V838 也是 rect），
 * 以前任何 rect 都会覆盖 `plazaRect`，导致广场行道树种到东校球场。
 * 现在只有 PLAZA_KEY 才产出 `plazaRect`，并抽成纯函数 `resolveTexturePlan` 供测试。
 */
import * as THREE from 'three';
import { createTexturedVenues, type TexturedVenueEntry } from './venues';
import type { Venue3d } from './types';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

/** 观赏池广场在配置里的固定 key（只有它会产出 plazaRect） */
export const PLAZA_KEY = 'pond_plaza';

export interface PlazaRect {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

export interface RawVenueTextureCfg {
  tex: string;
  mode: 'obb' | 'rect';
  x0?: number;
  z0?: number;
  x1?: number;
  z1?: number;
}

export interface RawVenueTextures {
  venues: Record<string, RawVenueTextureCfg>;
}

export interface TexturePlan {
  /** 本次会贴图的 venue id（obb 与 rect 都算） */
  venueIds: string[];
  /**
   * 纯色层应当跳过的 venue：
   *   贴图场地本身 + 被它们「几何覆盖」的场地。
   * 红旗操场内部还套着足球场/跳远区等 6 块小 sport venue，它们若各画一层纯色底，
   * 与跑道贴图只差 2 cm，拉远景会 z-fighting（两层左右互搏）。
   */
  excludeIds: string[];
  /** 仅观赏池广场 */
  plazaRect: PlazaRect | null;
}

/**
 * 一个场地的「顶点落在 target 内的比例」。
 * 不能用质心：环形场地（东校 6884 m² 运动场是 17 顶点环）的质心在环心，
 * 会被误判成"被覆盖"，整块地就没有底了。
 */
function coveredRatio(poly: [number, number][], target: [number, number][]): number {
  if (poly.length === 0) return 0;
  let hit = 0;
  let n = 0;
  const step = Math.max(1, Math.floor(poly.length / 24));
  for (let i = 0; i < poly.length; i += step) {
    const [x, z] = poly[i];
    n++;
    if (pointInPoly(target, x, z)) hit++;
  }
  let cx = 0;
  let cz = 0;
  for (const [x, z] of poly) {
    cx += x;
    cz += z;
  }
  n++;
  if (pointInPoly(target, cx / poly.length, cz / poly.length)) hit++;
  return hit / n;
}

function pointInPoly(poly: [number, number][], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** 纯函数：从配置推导「已贴图 venue 集合」与「观赏池广场矩形」（可单测） */
export function resolveTexturePlan(raw: RawVenueTextures, venues: Venue3d[]): TexturePlan {
  const known = new Set(venues.map((v) => v.id));
  const venueIds: string[] = [];
  let plazaRect: PlazaRect | null = null;
  for (const [key, cfg] of Object.entries(raw.venues)) {
    if (cfg.mode === 'rect' && key === PLAZA_KEY) {
      if (cfg.x0 === undefined || cfg.z0 === undefined || cfg.x1 === undefined || cfg.z1 === undefined) continue;
      plazaRect = { x0: cfg.x0, z0: cfg.z0, x1: cfg.x1, z1: cfg.z1 };
    }
    if (known.has(key)) venueIds.push(key);
  }
  // 被贴图场地覆盖的其它场地（面积 3/4 以上落在贴图内）→ 不再画纯色底。
  // 红旗操场内套着的足球场/跳远区就属于这种；阈值取 0.75 是为了放过
  // 只有部分重叠的大场地（环形运动场不能被整块排掉）。
  const COVER_RATIO = 0.75;
  const painted = new Set(venueIds);
  const exclusion = new Set(venueIds);
  const byId = new Map(venues.map((v) => [v.id, v]));
  for (const v of venues) {
    if (painted.has(v.id)) continue;
    for (const pid of venueIds) {
      const pv = byId.get(pid);
      if (!pv || pv.campus !== v.campus) continue;
      if (coveredRatio(v.footprint, pv.footprint) >= COVER_RATIO) {
        exclusion.add(v.id);
        break;
      }
    }
  }
  return { venueIds, excludeIds: [...exclusion], plazaRect };
}

export interface TexturedVenues {
  group: THREE.Group;
  /** 广场米制矩形（供行道树定位） */
  plazaRect: PlazaRect | null;
  /** 已贴图的 venue id */
  venueIds: string[];
  /** 纯色层应跳过的 venue（贴图场地 + 被它们覆盖的场地） */
  excludeIds: string[];
  dispose(): void;
}

export async function loadTexturedVenues(venues: Venue3d[]): Promise<TexturedVenues | null> {
  try {
    const res = await fetch(`${BASE}/data/campuses/venue_textures.json`);
    if (!res.ok) return null;
    const raw = (await res.json()) as RawVenueTextures;
    const plan = resolveTexturePlan(raw, venues);
    const loader = new THREE.TextureLoader();
    const textures: THREE.Texture[] = [];
    const entries: TexturedVenueEntry[] = [];
    // 逐块抬高：相邻场地 footprint 常共享/重叠 0.5~1 m 边界，同高会 z-fighting
    let layer = 0;
    const nextY = () => 0.09 + (layer++) * 0.003;

    for (const [key, cfg] of Object.entries(raw.venues)) {
      const tex = await loader.loadAsync(`${BASE}/data/campuses/${cfg.tex}`);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      textures.push(tex);
      if (cfg.mode === 'obb') {
        const v = venues.find((x) => x.id === key);
        if (!v) continue;
        entries.push({ footprint: v.footprint, texture: tex, mode: 'obb', y: nextY(), name: v.name || key });
      } else if (cfg.mode === 'rect') {
        if (cfg.x0 === undefined || cfg.z0 === undefined || cfg.x1 === undefined || cfg.z1 === undefined) continue;
        const r: PlazaRect = { x0: cfg.x0, z0: cfg.z0, x1: cfg.x1, z1: cfg.z1 };
        const v = venues.find((x) => x.id === key);
        entries.push({
          footprint: [
            [r.x0, r.z0],
            [r.x1, r.z0],
            [r.x1, r.z1],
            [r.x0, r.z1],
          ],
          texture: tex,
          mode: 'rect',
          rect: r,
          y: nextY(),
          name: v?.name || (key === PLAZA_KEY ? '观赏池广场' : key),
        });
      }
    }

    return {
      group: createTexturedVenues(entries),
      venueIds: plan.venueIds,
      excludeIds: plan.excludeIds,
      plazaRect: plan.plazaRect,
      dispose() {
        textures.forEach((t) => t.dispose());
      },
    };
  } catch {
    return null;
  }
}
