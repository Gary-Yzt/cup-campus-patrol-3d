import * as THREE from 'three';
import { TREE_MODEL_PARTS } from './tree-model-data';

/**
 * 简易树立体模型（运行时）
 *
 * 几何数据来自 `tree-model-data.ts`（由 `scripts/cup-data/build_tree_model.py`
 * 从 `blender4.5/简易树.blend` 烘焙，已减面 + 归一化到「树高 1、树根 y=0」）。
 *
 * 全场 1688 棵树共用**同一份几何与材质**，每个分组按部件各建一个 InstancedMesh，
 * 所以新增的绘制批次只有「校区数 × 部件数」，不随树的数量增长。
 */

export interface TreePart {
  name: string;
  geometry: THREE.BufferGeometry;
  material: THREE.MeshLambertMaterial;
  /** 该部件的三角面数（测试与文档引用） */
  triangles: number;
}

let cached: TreePart[] | null = null;

/** 取树部件（首次调用时构建并缓存，之后所有校区复用同一批几何/材质） */
export function treeParts(): TreePart[] {
  if (cached) return cached;
  cached = TREE_MODEL_PARTS.map((p) => {
    const vertCount = p.verts.length / 6;
    const position = new Float32Array(vertCount * 3);
    const normal = new Float32Array(vertCount * 3);
    for (let i = 0; i < vertCount; i++) {
      position[i * 3] = p.verts[i * 6];
      position[i * 3 + 1] = p.verts[i * 6 + 1];
      position[i * 3 + 2] = p.verts[i * 6 + 2];
      normal[i * 3] = p.verts[i * 6 + 3];
      normal[i * 3 + 1] = p.verts[i * 6 + 4];
      normal[i * 3 + 2] = p.verts[i * 6 + 5];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
    geometry.setIndex(p.indices);
    geometry.computeBoundingSphere();
    // Blender 的 Base Color 是线性值，Color 的默认工作空间也是线性，直接赋值不做转换
    const material = new THREE.MeshLambertMaterial({
      color: new THREE.Color(p.color[0], p.color[1], p.color[2]),
    });
    return {
      name: p.name,
      geometry,
      material,
      triangles: p.indices.length / 3,
    };
  });
  return cached;
}

/** 一棵树的三角面数（各部件之和） */
export function treeTriangles(): number {
  return treeParts().reduce((a, p) => a + p.triangles, 0);
}

/** 释放几何与材质（仅供测试/销毁使用；正常运行时是常驻缓存） */
export function disposeTreeParts(): void {
  if (!cached) return;
  for (const p of cached) {
    p.geometry.dispose();
    p.material.dispose();
  }
  cached = null;
}
