/**
 * 建筑层：buildings3d.json → 屋顶/墙面分离的挤出网格
 *
 * 材质策略：
 *   - 墙面：所有建筑共用一张 facade 图集（UV 落在各自槽位）→ 每校区 1 个 draw call
 *   - 屋顶：顶点色（roofColor）→ 所有屋顶共用 1 个材质 → 每校区 1 个 draw call
 *   - 没有材质条目的建筑（北/东校区暂未采样）= 白模（屋顶白、墙面默认槽位）
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { extrudeFootprintParts } from './geometry';
import type { BuildingMaterials } from './materials';
import type { Building3d } from './types';

/** 分类配色（保留给后续"按类别分配"的兜底方案） */
export const BUILDING_COLORS: Record<string, number> = {
  teaching: 0xd9c8a9,
  dormitory: 0xc9b8a3,
  dining: 0xe0b090,
  sports: 0xb8c8d8,
  library: 0xd8c090,
  medical: 0xe8e0d8,
  office: 0xcfc8bc,
  activity: 0xd0b8c0,
  other: 0xc8c0b4,
};

export const BUILDING_LABELS: Record<string, string> = {
  teaching: '教学',
  dormitory: '宿舍',
  dining: '餐饮',
  sports: '体育',
  library: '图书馆',
  medical: '医疗',
  office: '办公',
  activity: '活动',
  other: '其他',
};

/**
 * 过滤"场地占位方块"：官方平面图给的运动场/篮球场是 layout-fallback 的整块矩形
 * （如 LY-B039 覆盖 104×119 m、LY-B043 覆盖 94×174 m），挤出后会盖住 venue 贴图。
 * 这些要素只保留标签，不生成几何。
 */
function isVenuePlaceholder(b: Building3d): boolean {
  return b.source === 'layout-fallback' && b.category === 'sports';
}

export function createBuildingMeshes(
  buildings: Building3d[],
  materials: BuildingMaterials | null = null,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'buildings';

  const byCampus = new Map<string, Building3d[]>();
  let skipped = 0;
  for (const b of buildings) {
    if (isVenuePlaceholder(b)) {
      skipped++;
      continue;
    }
    const arr = byCampus.get(b.campus) ?? [];
    arr.push(b);
    byCampus.set(b.campus, arr);
  }
  // 只保留标签、不生成几何的场地占位方块数量（供测试断言）
  group.userData.venuePlaceholders = skipped;

  const fallbackWall = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const fallbackRoof = new THREE.MeshLambertMaterial({ vertexColors: true });

  for (const [campus, arr] of byCampus) {
    // 墙面按贴图分桶（每桶一个 draw call），屋顶合一个（顶点色）
    const buckets = new Map<string, THREE.BufferGeometry[]>();
    const roofs: THREE.BufferGeometry[] = [];
    for (const b of arr) {
      const entry = materials?.entry(b.id);
      const parts = extrudeFootprintParts(b.footprint, b.height, {
        metersPerTile: materials?.textureMeters ?? 4,
        roofColor: entry?.roofColor ?? '#ffffff',
        holes: b.holes,
      });
      const key = materials ? materials.wallKey(b.id) : '__white';
      const list = buckets.get(key) ?? [];
      list.push(parts.wall);
      buckets.set(key, list);
      roofs.push(parts.roof);
    }

    for (const [key, geos] of buckets) {
      const wallGeo = mergeGeometries(geos, false);
      geos.forEach((g) => g.dispose());
      if (!wallGeo) continue;
      const mat = materials ? materials.wallMaterialByKey(key) : fallbackWall;
      const mesh = new THREE.Mesh(wallGeo, mat);
      mesh.name = `buildings-${campus}-wall-${key === '__white' ? 'white' : key.split('/').pop()}`;
      mesh.userData.campus = campus;
      group.add(mesh);
    }

    const roofGeo = mergeGeometries(roofs, false);
    roofs.forEach((g) => g.dispose());
    if (roofGeo) {
      const mesh = new THREE.Mesh(roofGeo, materials ? materials.roof : fallbackRoof);
      mesh.name = `buildings-${campus}-roof`;
      mesh.userData.campus = campus;
      group.add(mesh);
    }
  }
  return group;
}

/** 屋顶描边（可选装饰，突出天际线） */
export function createBuildingOutlines(buildings: Building3d[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'building-outlines';
  const byCampus = new Map<string, THREE.BufferGeometry[]>();
  for (const b of buildings) {
    for (const ring of [b.footprint, ...(b.holes ?? [])]) {
      const pts = ring.map(([x, z]) => new THREE.Vector3(x, b.height + 0.15, z));
      if (pts.length < 2) continue;
      pts.push(pts[0].clone());
      byCampus.set(b.campus, [...(byCampus.get(b.campus) ?? []), new THREE.BufferGeometry().setFromPoints(pts)]);
    }
  }
  for (const [campus, arr] of byCampus) {
    const mat = new THREE.LineBasicMaterial({ color: 0x6b5d4f, transparent: true, opacity: 0.55 });
    for (const g of arr) {
      const line = new THREE.Line(g, mat);
      line.name = `outline-${campus}`;
      group.add(line);
    }
  }
  return group;
}
