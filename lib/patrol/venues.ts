/**
 * 场地层：venues3d.json → 运动场/林地/水体/停车场贴片 + 树木实例化
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { flatFootprint, flatFootprintUV, mergeByCampus, roadRibbonMiter } from './geometry';
import type { Building3d, CampusKey, RoadSeg, TreePoint, Venue3d } from './types';
import { treeParts } from './tree-model';

const VENUE_COLORS: Record<string, number> = {
  // Gate 5：0x9DB87A → 0x56A876。纯色层走 Lambert，实测三通道净系数 (0.799, 0.756, 0.692)，
  // 渲染后正好 = #4D9463 —— 与简易场地（Basic 直出 #4D9463）、东校草地、field_east 上半绿完全一致，
  // 且与校区地台 #B7C9A4 的渲染色差从 ΔE 13.8 拉到 27.1（不再融在一起）。
  sport: 0x56a876,
  wood: 0x7fa05c,
  water: 0x6fa8c8,
  parking: 0xa8a49c,
};

const VENUE_LABELS: Record<string, string> = {
  sport: '运动场',
  wood: '绿地',
  water: '水体',
  parking: '停车场',
};

export { VENUE_COLORS, VENUE_LABELS };

/** 纯色场地填充高度（贴图层必须高于它） */
export const VENUE_FILL_Y = 0.06;

/**
 * @param opts.excludeIds 已贴图的 venue：不再生成纯色底。
 *   否则 rect 贴图（y=0.05）会被纯色底（y=0.06）整片盖住——东校运动场贴图就是这么"消失"的。
 */
export function createVenueMeshes(
  venues: Venue3d[],
  opts: { excludeIds?: Iterable<string> } = {},
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'venues';
  const skip = new Set(opts.excludeIds ?? []);
  const list = skip.size > 0 ? venues.filter((v) => !skip.has(v.id)) : venues;
  const keyed = new Map<string, Venue3d[]>();
  for (const v of list) {
    const k = `${v.campus}|${v.type}`;
    keyed.set(k, [...(keyed.get(k) ?? []), v]);
  }
  for (const [k, arr] of keyed) {
    const [campus, type] = k.split('|');
    const merged = mergeByCampus(arr, (v) => flatFootprint(v.footprint, VENUE_FILL_Y));
    const g = merged.get(campus);
    if (!g) continue;
    const mat = new THREE.MeshLambertMaterial({ color: VENUE_COLORS[type] ?? 0x999999 });
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = `venues-${campus}-${type}`;
    mesh.userData.campus = campus;
    group.add(mesh);
  }
  return group;
}

/**
 * 实测点位树：使用与其他树一致的圆形贴图公告板，并避开新路网。
 * 旧实现用六边形圆锥树冠，俯视会像路上散落的正六边形补丁。
 */
export function createExplicitTrees(trees: TreePoint[], roads: RoadSeg[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'trees-explicit';
  const kept = trees.filter((t) => {
    for (const road of roads) {
      if (road.campus !== t.campus) continue;
      const clearance = (road.width && road.width > 0.5 ? road.width : 3) / 2 + 0.8;
      for (let i = 0; i < road.line.length - 1; i++) {
        const a = road.line[i];
        const b = road.line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len2 = dx * dx + dz * dz;
        let u = len2 > 1e-9 ? ((t.x - a[0]) * dx + (t.z - a[1]) * dz) / len2 : 0;
        u = Math.max(0, Math.min(1, u));
        if (Math.hypot(t.x - a[0] - u * dx, t.z - a[1] - u * dz) < clearance) return false;
      }
    }
    return true;
  });
  for (const m of buildTreeInstances(kept, 'trees-explicit')) group.add(m);
  group.userData.kept = kept.length;
  group.userData.removedOnRoad = trees.length - kept.length;
  return group;
}

/** 点在多边形内（射线法） */
function pointInPoly(foot: [number, number][], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = foot.length - 1; i < foot.length; j = i++) {
    const [xi, zi] = foot[i];
    const [xj, zj] = foot[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function polyArea2(foot: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < foot.length; i++) {
    const [x1, z1] = foot[i];
    const [x2, z2] = foot[(i + 1) % foot.length];
    a += x1 * z2 - x2 * z1;
  }
  return Math.abs(a) / 2;
}

/** 确定性伪随机（保证每次刷新树的分布一致） */
function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 绿化：在 wood 多边形内按「每 perAreaM2 平方米一棵」摆树（避让建筑）
 * 立体树几何 + tree_round 贴图（alphaTest 硬边），整校区一个 InstancedMesh。
 */
export function createTreesFromPolygons(
  venues: Venue3d[],
  buildings: Building3d[],
  opts: {
    campus?: CampusKey;
    perAreaM2?: number;
    minSpacingM?: number;
    /** 传入道路后，树不会种在路面上（含 1.2 m 路肩） */
    roads?: { line: [number, number][]; width?: number; class: string; campus: CampusKey }[];
    /** 距建筑轮廓小于此距离的树不种（给楼前铺装留位，南校用） */
    nearBuildingClearanceM?: number;
    /**
     * 这些矩形范围内一棵树都不种（观赏池广场等）。
     * 注意是「撒完点再剔除」而不是「撒点时跳过」：撒点序列完全不变，
     * 因此矩形之外的每一棵树位置、高度、朝向都与剔除前逐棵一致。
     */
    excludeRects?: { x0: number; z0: number; x1: number; z1: number }[];
  } = {},
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'trees-polygon';
  const campus = opts.campus;
  const perArea = opts.perAreaM2 ?? 60;
  const minSpacing = opts.minSpacingM ?? 4.5;

  const woods = venues
    .filter((v) => v.type === 'wood' && (!campus || v.campus === campus))
    .sort((a, b) => b.area_m2 - a.area_m2);
  if (woods.length === 0) return group;

  const blockers = buildings.filter((b) => !campus || b.campus === campus).map((b) => b.footprint);
  // 路面避让：把每条路拆成「段 + 半径」，树中心与段距离小于半径则放弃
  const roadSegs: { a: [number, number]; b: [number, number]; r: number }[] = [];
  for (const r of opts.roads ?? []) {
    if (campus && r.campus !== campus) continue;
    const rad = (r.width && r.width > 0.5 ? r.width : 3) / 2 + 1.2;
    for (let i = 0; i < r.line.length - 1; i++) {
      roadSegs.push({ a: r.line[i], b: r.line[i + 1], r: rad });
    }
  }
  const clearance = opts.nearBuildingClearanceM ?? 0;
  const bldEdges: { a: [number, number]; b: [number, number] }[] = [];
  if (clearance > 0) {
    for (const f of blockers) {
      for (let i = 0; i < f.length; i++) {
        bldEdges.push({ a: f[i], b: f[(i + 1) % f.length] });
      }
    }
  }
  const nearBuilding = (x: number, z: number): boolean => {
    for (const e of bldEdges) {
      const dx = e.b[0] - e.a[0];
      const dz = e.b[1] - e.a[1];
      const L2 = dx * dx + dz * dz;
      let t = L2 > 1e-9 ? ((x - e.a[0]) * dx + (z - e.a[1]) * dz) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = x - (e.a[0] + t * dx);
      const ez = z - (e.a[1] + t * dz);
      if (ex * ex + ez * ez < clearance * clearance) return true;
    }
    return false;
  };

  const onRoad = (x: number, z: number): boolean => {
    for (const s2 of roadSegs) {
      const dx = s2.b[0] - s2.a[0];
      const dz = s2.b[1] - s2.a[1];
      const L2 = dx * dx + dz * dz;
      let t = L2 > 1e-9 ? ((x - s2.a[0]) * dx + (z - s2.a[1]) * dz) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = x - (s2.a[0] + t * dx);
      const ez = z - (s2.a[1] + t * dz);
      if (ex * ex + ez * ez < s2.r * s2.r) return true;
    }
    return false;
  };
  const rng = mulberry32(20261019);
  const points: { x: number; z: number }[] = [];
  const cell = minSpacing;
  const grid = new Map<string, { x: number; z: number }[]>();
  const key = (x: number, z: number) => `${Math.floor(x / cell)}|${Math.floor(z / cell)}`;
  const tooClose = (x: number, z: number): boolean => {
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const arr = grid.get(`${cx + dx}|${cz + dz}`);
        if (!arr) continue;
        for (const p of arr) if (Math.hypot(p.x - x, p.z - z) < minSpacing) return true;
      }
    }
    return false;
  };
  const addPoint = (x: number, z: number) => {
    const p = { x, z };
    points.push(p);
    const k = key(x, z);
    const arr = grid.get(k) ?? [];
    arr.push(p);
    grid.set(k, arr);
  };

  for (const w of woods) {
    const foot = w.footprint;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of foot) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const want = Math.max(1, Math.round(polyArea2(foot) / perArea));
    let placed = 0;
    for (let attempt = 0; attempt < want * 40 && placed < want; attempt++) {
      const x = minX + rng() * (maxX - minX);
      const z = minZ + rng() * (maxZ - minZ);
      if (!pointInPoly(foot, x, z)) continue;
      if (blockers.some((f) => pointInPoly(f, x, z))) continue;
      if (roadSegs.length > 0 && onRoad(x, z)) continue;
      if (bldEdges.length > 0 && nearBuilding(x, z)) continue;
      if (tooClose(x, z)) continue;
      addPoint(x, z);
      placed++;
    }
  }

  if (points.length === 0) return group;
  const rects = opts.excludeRects ?? [];
  const keep =
    rects.length === 0
      ? undefined
      : (p: { x: number; z: number }) =>
          !rects.some((r) => p.x > r.x0 && p.x < r.x1 && p.z > r.z0 && p.z < r.z1);
  for (const m of buildTreeInstances(points, `trees-${campus ?? 'all'}`, rng, { keep })) group.add(m);
  group.userData.count = keep ? points.filter(keep).length : points.length;
  group.userData.excluded = keep ? points.length - group.userData.count : 0;
  return group;
}

/**
 * 楼前铺装（南校「楼间全是路」的视觉表达）
 *
 * 沿每栋楼 footprint 轮廓铺 width 宽的铺装环带：相邻楼的环带在重叠处自然连成一片，
 * 楼间空地因此变成连续铺装。y 略低于最窄路面（0.11），保证道路压在铺装之上。
 */
export function createCourtyardPaving(
  buildings: Building3d[],
  campus: CampusKey,
  opts: { width?: number; y?: number } = {},
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'courtyard-paving';
  const width = opts.width ?? 12;
  const y = opts.y ?? 0.1;
  const geos: THREE.BufferGeometry[] = [];
  const list = buildings.filter(
    (b) =>
      b.campus === campus &&
      (b.area_m2 ?? 0) > 1 &&
      !(b.source === 'layout-fallback' && b.category === 'sports'),
  );
  list.forEach((b) => {
    if (b.footprint.length < 4) return;
    const ring = [...b.footprint, b.footprint[0]];
    const g = roadRibbonMiter(ring, width, y);
    if (g.getAttribute('position')) geos.push(g);
  });
  if (geos.length === 0) return group;
  const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
  if (geos.length > 1) for (const g of geos) g.dispose();
  if (!merged) return group;
  const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color: 0xbdbab2, depthWrite: false }));
  mesh.renderOrder = 28;
  mesh.name = `courtyard-${campus}`;
  group.add(mesh);
  group.userData.count = list.length;
  return group;
}

/**
 * 给定坐标直接摆树，返回**每个部件一个** InstancedMesh（树干 + 树冠）。
 *
 * 树的几何来自 `blender4.5/简易树.blend`（见 tree-model.ts），全场共用同一份，
 * 因此这里的实例数只影响绘制数量、不影响绘制批次。
 */
export function buildTreeInstances(
  points: { x: number; z: number }[],
  name: string,
  rng: () => number = mulberry32(7),
  opts: { keep?: (p: { x: number; z: number }, i: number) => boolean } = {},
): THREE.InstancedMesh[] {
  const parts = treeParts();
  const keepMask = points.map((p, i) => (opts.keep ? opts.keep(p, i) : true));
  const keptCount = keepMask.reduce((a, b) => a + (b ? 1 : 0), 0);
  const meshes = parts.map((part) => {
    const im = new THREE.InstancedMesh(part.geometry, part.material, keptCount);
    im.name = `${name}-${part.name}`;
    im.frustumCulled = false; // 实例分布在整个校区，按单棵包围球剔除会误杀
    return im;
  });

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const sc = new THREE.Vector3();
  const t = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let slot = 0;
  points.forEach((p, i) => {
    // 无论这一棵是否种，都照常消耗 3 次随机数，保证剔除后其余树不发生位移/变形
    const height = 6 + rng() * 3;
    const wide = 0.92 + rng() * 0.16;
    const yaw = rng() * Math.PI * 2;
    if (!keepMask[i]) return;
    q.setFromAxisAngle(up, yaw);
    // 模型自带比例（冠幅 ≈ 0.5 树高），所以按高度等比缩放，只做轻微横向变化
    sc.set(height * wide, height, height * wide);
    t.set(p.x, 0, p.z);
    m.compose(t, q, sc);
    for (const im of meshes) im.setMatrixAt(slot, m);
    slot++;
  });
  for (const im of meshes) {
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
  }
  return meshes;
}

/**
 * 简易场地：平铺纯色 + 红线勾边（用于 layout-fallback 的"只有区域没有楼"的占位块，
 * 如北校网球场、东校运动场）。不再挤出成体块，避免盖住 venue 贴图。
 */
export function createSimpleFields(
  buildings: Building3d[],
  opts: { fill?: number; border?: number; y?: number } = {},
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'simple-fields';
  const fill = opts.fill ?? 0x4d9463;
  const border = opts.border ?? 0xce5c54;
  const y = opts.y ?? 0.07;
  // 地面平铺色用不受光材质：r155+ 物理光照下 Lambert 的净系数约 (0.799, 0.756, 0.692)，
  // 是「压暗」而不是「乘亮」，同一 hex 在 Lambert/Basic 两种材质上会差约 20%，色号会失真
  const fillMat = new THREE.MeshBasicMaterial({ color: fill });
  const lineMat = new THREE.LineBasicMaterial({ color: border });
  for (const b of buildings) {
    if (b.footprint.length < 3) continue;
    const geo = flatFootprint(b.footprint, y);
    const mesh = new THREE.Mesh(geo, fillMat);
    mesh.name = `simple-field-${b.id}`;
    group.add(mesh);
    // 红线勾边（抬高一点避免 z-fighting）
    const pts = b.footprint.map(([x, z]) => new THREE.Vector3(x, y + 0.03, z));
    pts.push(pts[0].clone());
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), lineMat);
    line.name = `simple-field-border-${b.id}`;
    group.add(line);
  }
  return group;
}

/**
 * 带贴图的场地（田径场 / 广场）：
 *   obb  —— 按 footprint 主成分方向铺满贴图（跑道长轴 = 贴图横向）
 *   rect —— 按给定米制矩形做 1:1 映射（广场）
 */
export interface TexturedVenueEntry {
  footprint: [number, number][];
  texture: THREE.Texture;
  mode: 'obb' | 'rect';
  rect?: { x0: number; z0: number; x1: number; z1: number };
  y?: number;
  name?: string;
}

export function createTexturedVenues(entries: TexturedVenueEntry[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'venues-textured';
  for (const e of entries) {
    let project: (x: number, z: number) => [number, number];
    if (e.mode === 'rect') {
      const r = e.rect!;
      const w = Math.max(r.x1 - r.x0, 1e-6);
      const d = Math.max(r.z1 - r.z0, 1e-6);
      project = (x, z) => [(x - r.x0) / w, (r.z1 - z) / d];
    } else {
      const pts = e.footprint;
      let cx = 0;
      let cz = 0;
      for (const [x, z] of pts) {
        cx += x;
        cz += z;
      }
      cx /= pts.length;
      cz /= pts.length;
      // 主成分（幂迭代，取最大方差方向）
      let ax = 1;
      let az = 0;
      for (let it = 0; it < 24; it++) {
        let sxx = 0;
        let sxz = 0;
        let szz = 0;
        for (const [x, z] of pts) {
          const dx = x - cx;
          const dz = z - cz;
          sxx += dx * dx;
          sxz += dx * dz;
          szz += dz * dz;
        }
        const nx = sxx * ax + sxz * az;
        const nz = sxz * ax + szz * az;
        const len = Math.hypot(nx, nz) || 1;
        ax = nx / len;
        az = nz / len;
      }
      const bx = -az;
      const bz = ax;
      let u0 = Infinity;
      let u1 = -Infinity;
      let v0 = Infinity;
      let v1 = -Infinity;
      for (const [x, z] of pts) {
        const dx = x - cx;
        const dz = z - cz;
        const u = dx * ax + dz * az;
        const v = dx * bx + dz * bz;
        u0 = Math.min(u0, u);
        u1 = Math.max(u1, u);
        v0 = Math.min(v0, v);
        v1 = Math.max(v1, v);
      }
      const su = Math.max(u1 - u0, 1e-6);
      const sv = Math.max(v1 - v0, 1e-6);
      project = (x, z) => {
        const dx = x - cx;
        const dz = z - cz;
        return [(dx * ax + dz * az - u0) / su, (dx * bx + dz * bz - v0) / sv];
      };
    }
    const geo = flatFootprintUV(e.footprint, e.y ?? 0.07, project);
    // 贴图层：不参与光照（保持贴图原色）+ polygonOffset 让它在深度上压过下方纯色底/绿地，
    // 双保险解决「拉远景两层互搏」（纯靠 y 差在远处深度精度不足）
    const mat = new THREE.MeshBasicMaterial({
      map: e.texture,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `venue-tex-${e.name ?? 'x'}`;
    group.add(mesh);
  }
  return group;
}

