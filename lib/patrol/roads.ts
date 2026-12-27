/**
 * 道路层：roads.json → 连续斜接条带（无圆盘、无顶点补丁）
 *
 * 分级配色 + 分级高度：
 *   service（校内车行道）最宽最深，pedestrian（步道）中等，path（小径）最窄最浅。
 * 每条路给一个亚毫米级 y 偏移，避免同层路面共面闪烁。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { roadRibbonMiter } from './geometry';
import type { CampusKey, PavedArea, RoadSeg } from './types';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

/** 有路缘石的道路等级（车行道；步道只铺装不描边） */
const CURB_CLASSES = new Set(['service', 'living_street', 'residential', 'unclassified']);

export function hasRoadCurb(cls: string): boolean {
  return CURB_CLASSES.has(cls);
}

/** 路缘石与路面的共用参数（补丁层复用同一套标准） */
export const ROAD_CURB_COLOR = 0xc9c6be;
export const ROAD_CURB_EXTRA_WIDTH_M = 0.8;
export const ROAD_CURB_Y_OFFSET_M = 0.012;

/**
 * 防闪烁固定顺序（数字越大越后画）：
 *   路缘 30 < 纯色路面 31 < 可通行沥青 32 < service 33 < 缺口补丁 34/35。
 * 相对遮挡关系与旧版一致（旧：路缘 30 < 纯色/沥青 31 < service 32），
 * 只把中间让出一层给新铺的步道沥青。
 */
export const ROAD_RENDER_ORDER = {
  curb: 30,
  plain: 31,
  asphalt: 32,
  service: 33,
} as const;

export const PAVING_RENDER_ORDER = {
  surface: 34,
  service: 35,
} as const;

/** 沥青贴图（4 m 一循环，世界坐标 UV，加载失败则回退纯色） */
export async function loadAsphaltTexture(): Promise<THREE.Texture | null> {
  try {
    const tex = await new THREE.TextureLoader().loadAsync(`${BASE}/data/campuses/textures/asphalt.png`);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  } catch {
    return null;
  }
}

interface RoadStyle {
  color: number;
  /** 路面基准高度 */
  y: number;
  /** 缺省宽度（数据没写 width 时） */
  width: number;
}

const ROAD_STYLE: Record<string, RoadStyle> = {
  service: { color: 0x8e8e92, y: 0.13, width: 6 },
  living_street: { color: 0x8e8e92, y: 0.13, width: 5 },
  residential: { color: 0x9a9a9e, y: 0.13, width: 5 },
  unclassified: { color: 0x9a9a9e, y: 0.13, width: 4.5 },
  pedestrian: { color: 0xbcb9b0, y: 0.12, width: 3 },
  footway: { color: 0xc6c2b8, y: 0.11, width: 1.5 },
  path: { color: 0xc6c2b8, y: 0.11, width: 1.8 },
};

const FALLBACK: RoadStyle = { color: 0xb4b1a9, y: 0.12, width: 3.5 };

export function roadStyle(cls: string): RoadStyle {
  return ROAD_STYLE[cls] ?? FALLBACK;
}

/** 渲染用的路面宽度（数据优先，缺省按等级） */
export function roadWidth(seg: Pick<RoadSeg, 'class' | 'width'>): number {
  const w = seg.width;
  if (typeof w === 'number' && w > 0.5) return Math.min(w, 14);
  return roadStyle(seg.class).width;
}

/**
 * 道路层网格。
 *
 * @param passableRoadIds 机器狗可通行的道路 id（来自 paving 计划）。缺省时保持
 *   旧行为：只有 service 铺沥青。给定时，这些非 service 路也原地换沥青材质，
 *   几何、宽度、y、路缘全部沿用原道路逐条规则，不新增第二层路面。
 */
export function createRoadMeshes(
  roads: RoadSeg[],
  asphalt: THREE.Texture | null = null,
  passableRoadIds?: ReadonlySet<string>,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'roads';
  const curbByCampus = new Map<CampusKey, THREE.BufferGeometry[]>();

  // 按 校区 × 等级 × 是否可通行沥青 分桶，每桶合并成一个 mesh。
  // 同一等级里 plain 与 asphalt 必须分开，才能同时保留“封路/无图边不铺”和固定遮挡顺序。
  const buckets = new Map<string, RoadSeg[]>();
  for (const r of roads) {
    const pavedIntent = r.class === 'service' || (passableRoadIds?.has(r.id) ?? false);
    const k = `${r.campus}|${r.class}|${pavedIntent ? 1 : 0}`;
    const arr = buckets.get(k);
    if (arr) arr.push(r);
    else buckets.set(k, [r]);
  }

  for (const [key, arr] of buckets) {
    const [campus, cls, pavedFlag] = key.split('|') as [CampusKey, string, string];
    const pavedIntent = pavedFlag === '1';
    const style = roadStyle(cls);
    const geos: THREE.BufferGeometry[] = [];
    arr.forEach((r) => {
      if (r.line.length < 2) return;
      // 同一等级共面即可；路面之间不写深度，重叠由固定 renderOrder 决定，
      // 不再靠逐路毫米级抬高来躲避 z-fighting（拉远后那套方法会失效）。
      const y = style.y;
      const w = roadWidth(r);
      // 路缘石：比路面宽 0.8 m、低 1.2 cm 的一圈浅灰带，被路面压住只露两侧
      if (hasRoadCurb(cls)) {
        const list = curbByCampus.get(campus) ?? [];
        list.push(roadRibbonMiter(r.line, w + ROAD_CURB_EXTRA_WIDTH_M, y - ROAD_CURB_Y_OFFSET_M));
        curbByCampus.set(campus, list);
      }
      const g = roadRibbonMiter(r.line, w, y);
      if (g.getAttribute('position')) geos.push(g);
    });
    if (geos.length === 0) continue;
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (geos.length > 1) for (const g of geos) g.dispose();
    if (!merged) continue;

    // 可通行路面铺沥青（贴图自带明度）；封路/无图边的纯色路保持原样。
    // 地面铺装仍做深度测试（会被建筑、机器人正确遮挡），但不写深度：
    // 路口重叠和路缘不再互相争抢深度，拉远景也不会闪烁。
    const useAsphalt = pavedIntent && asphalt !== null;
    const mat = new THREE.MeshBasicMaterial({
      ...(useAsphalt ? { map: asphalt, color: 0xffffff } : { color: style.color }),
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const mesh = new THREE.Mesh(merged, mat);
    mesh.renderOrder =
      cls === 'service' || hasRoadCurb(cls)
        ? ROAD_RENDER_ORDER.service
        : pavedIntent
          ? ROAD_RENDER_ORDER.asphalt
          : ROAD_RENDER_ORDER.plain;
    mesh.name = `roads-${campus}-${cls}${pavedIntent ? '' : '-plain'}`;
    mesh.userData.campus = campus;
    mesh.userData.class = cls;
    mesh.userData.paved = pavedIntent;
    mesh.userData.asphalt = useAsphalt;
    group.add(mesh);
  }

  // 路缘石（按校区合并，3 个 mesh）
  for (const [campus, arr] of curbByCampus) {
    if (arr.length === 0) continue;
    const merged = arr.length === 1 ? arr[0] : mergeGeometries(arr, false);
    if (arr.length > 1) for (const g of arr) g.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(
      merged,
      new THREE.MeshBasicMaterial({ color: ROAD_CURB_COLOR, depthWrite: false }),
    );
    mesh.renderOrder = ROAD_RENDER_ORDER.curb;
    mesh.name = `roads-${campus}-curb`;
    mesh.userData.campus = campus;
    group.add(mesh);
  }
  return group;
}

/** 面状铺装（广场/路口面）：浅灰，略低于最窄路面 */
export function createPavedMeshes(areas: PavedArea[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'paved-areas';
  const byCampus = new Map<string, THREE.BufferGeometry[]>();
  for (const a of areas) {
    if (a.ring.length < 3) continue;
    const g = flatRing(a.ring, 0.105);
    if (!g) continue;
    byCampus.set(a.campus, [...(byCampus.get(a.campus) ?? []), g]);
  }
  for (const [campus, arr] of byCampus) {
    const merged = arr.length === 1 ? arr[0] : mergeGeometries(arr, false);
    if (arr.length > 1) for (const g of arr) g.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color: 0xc6c2b8, depthWrite: false }));
    mesh.renderOrder = 28;
    mesh.name = `paved-${campus}`;
    mesh.userData.campus = campus;
    group.add(mesh);
  }
  return group;
}

/** ring → 水平面（逐三角形校正绕序，避免逆时针被背面剔除） */
function flatRing(ring: [number, number][], y: number): THREE.BufferGeometry | null {
  if (ring.length < 3) return null;
  // 扇形三角化：铺装面都是凸/近凸小多边形，扇形足够；退化三角形按面积剔除
  const pos: number[] = [];
  const nor: number[] = [];
  const a = ring[0];
  for (let i = 1; i < ring.length - 1; i++) {
    let b = ring[i];
    let c = ring[i + 1];
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(cross) < 1e-6) continue;
    if (cross > 0) {
      const t = b;
      b = c;
      c = t;
    }
    pos.push(a[0], y, a[1], b[0], y, b[1], c[0], y, c[1]);
    nor.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  }
  if (pos.length === 0) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(Array.from({ length: (pos.length / 3) * 2 }, () => 0), 2));
  return g;
}

/** 道路中心线（调试用，?debug=roads 时开启） */
export function createRoadLines(roads: RoadSeg[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'road-lines';
  const byCampus = new Map<string, number[]>();
  for (const r of roads) {
    if (r.line.length < 2) continue;
    const arr = byCampus.get(r.campus) ?? [];
    for (let i = 0; i < r.line.length - 1; i++) {
      arr.push(r.line[i][0], 0.3, r.line[i][1], r.line[i + 1][0], 0.3, r.line[i + 1][1]);
    }
    byCampus.set(r.campus, arr);
  }
  for (const [campus, arr] of byCampus) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const l = new THREE.LineSegments(
      g,
      new THREE.LineBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.6 }),
    );
    l.name = `roadline-${campus}`;
    group.add(l);
  }
  group.visible = false;
  return group;
}
