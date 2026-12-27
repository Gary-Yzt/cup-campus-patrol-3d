/**
 * 缺口补丁网格：把 paving.ts 的缺口折线变成与既有道路同标准的沥青条带。
 *
 * 复用：
 *   - roadRibbonMiter：连续斜接条带 + 世界坐标 UV（4 m 一循环）
 *   - roadStyle：等级 y / 纯色兜底
 *   - hasRoadCurb / 路缘颜色 / 0.8 m 外扩 / 1.2 cm 下压
 *   - depthWrite=false + polygonOffset −1/−1 + 固定 renderOrder
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { roadRibbonMiter } from './geometry';
import {
  hasRoadCurb,
  PAVING_RENDER_ORDER,
  ROAD_CURB_COLOR,
  ROAD_CURB_EXTRA_WIDTH_M,
  ROAD_CURB_Y_OFFSET_M,
  ROAD_RENDER_ORDER,
  roadStyle,
} from './roads';
import type { CampusKey } from './types';
import type { PavingPatch, PavingPlan } from './paving';

interface PatchBucket {
  campus: CampusKey;
  cls: string;
  patches: PavingPatch[];
}

/**
 * 生成补丁层。没有补丁时返回空 Group（场景仍可正常挂载）。
 * asphalt 为 null 时按等级纯色兜底，不抛错。
 */
export function createPavingPatchMeshes(
  plan: PavingPlan,
  asphalt: THREE.Texture | null = null,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'paving-patches';
  group.userData.patchCount = plan.patches.length;

  const surfaceBuckets = new Map<string, PatchBucket>();
  const curbByCampus = new Map<CampusKey, PavingPatch[]>();

  for (const patch of plan.patches) {
    if (patch.line.length < 2) continue;
    const key = `${patch.campus}|${patch.cls}`;
    const bucket = surfaceBuckets.get(key);
    if (bucket) bucket.patches.push(patch);
    else surfaceBuckets.set(key, { campus: patch.campus, cls: patch.cls, patches: [patch] });
    if (patch.curb) {
      const list = curbByCampus.get(patch.campus) ?? [];
      list.push(patch);
      curbByCampus.set(patch.campus, list);
    }
  }

  for (const { campus, cls, patches } of surfaceBuckets.values()) {
    const geos = patches.map((p) => roadRibbonMiter(p.line, p.width, p.y));
    const valid = geos.filter((g) => g.getAttribute('position'));
    for (const g of geos) if (!valid.includes(g)) g.dispose();
    if (!valid.length) continue;
    const merged = valid.length === 1 ? valid[0] : mergeGeometries(valid, false);
    if (valid.length > 1) for (const g of valid) g.dispose();
    if (!merged) continue;
    const useAsphalt = asphalt !== null;
    const mat = new THREE.MeshBasicMaterial({
      ...(useAsphalt ? { map: asphalt, color: 0xffffff } : { color: roadStyle(cls).color }),
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const mesh = new THREE.Mesh(merged, mat);
    mesh.renderOrder = hasRoadCurb(cls) ? PAVING_RENDER_ORDER.service : PAVING_RENDER_ORDER.surface;
    mesh.name = `paving-${campus}-${cls}`;
    mesh.userData.campus = campus;
    mesh.userData.class = cls;
    mesh.userData.asphalt = useAsphalt;
    group.add(mesh);
  }

  for (const [campus, patches] of curbByCampus) {
    const geos = patches.map((p) =>
      roadRibbonMiter(
        p.line,
        p.width + ROAD_CURB_EXTRA_WIDTH_M,
        p.y - ROAD_CURB_Y_OFFSET_M,
      ),
    );
    const valid = geos.filter((g) => g.getAttribute('position'));
    for (const g of geos) if (!valid.includes(g)) g.dispose();
    if (!valid.length) continue;
    const merged = valid.length === 1 ? valid[0] : mergeGeometries(valid, false);
    if (valid.length > 1) for (const g of valid) g.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(
      merged,
      new THREE.MeshBasicMaterial({ color: ROAD_CURB_COLOR, depthWrite: false }),
    );
    mesh.renderOrder = ROAD_RENDER_ORDER.curb;
    mesh.name = `paving-${campus}-curb`;
    mesh.userData.campus = campus;
    group.add(mesh);
  }

  return group;
}
