/**
 * 地层：大地平面 + 校区边界 + 校区名称标签
 * 老师要求「三维图把三校区分开」——除路网天然隔离外，
 * 用边界虚线框 + 顶部悬浮文字标签强化可读性。
 */
import * as THREE from 'three';
import type { CampusMeta } from './types';

/** 地面配色（导出给冒烟测试做对比度断言） */
export const GROUND_COLORS = { main: 0xa7bb91, campus: 0xb7c9a4 } as const;

export function createGround(campuses: CampusMeta[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'ground';
  // 全场大平面（含校外灰底，衬托三个校区）
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const c of campuses) {
    minX = Math.min(minX, c.extent[0]);
    minZ = Math.min(minZ, c.extent[1]);
    maxX = Math.max(maxX, c.extent[2]);
    maxZ = Math.max(maxZ, c.extent[3]);
  }
  const pad = 220;
  const w = maxX - minX + pad * 2;
  const d = maxZ - minZ + pad * 2;
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(w, d),
    new THREE.MeshLambertMaterial({ color: GROUND_COLORS.main }),
  );
  plane.rotation.x = -Math.PI / 2;
  plane.position.set((minX + maxX) / 2, -0.05, (minZ + maxZ) / 2);
  plane.name = 'ground-plane';
  group.add(plane);

  // 每校区浅色地台（比校外底色略浅，保持三校区可区分）
  for (const c of campuses) {
    const [x0, z0, x1, z1] = c.extent;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(x1 - x0, z1 - z0),
      new THREE.MeshLambertMaterial({ color: GROUND_COLORS.campus }),
    );
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set((x0 + x1) / 2, -0.02, (z0 + z1) / 2);
    mesh.name = `ground-${c.key}`;
    group.add(mesh);
  }

  // 边界虚线框
  for (const c of campuses) {
    const [x0, z0, x1, z1] = c.extent;
    const pts = [
      new THREE.Vector3(x0, 0.12, z0),
      new THREE.Vector3(x1, 0.12, z0),
      new THREE.Vector3(x1, 0.12, z1),
      new THREE.Vector3(x0, 0.12, z1),
      new THREE.Vector3(x0, 0.12, z0),
    ];
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({
        color: 0x6f8a63,
        dashSize: 6,
        gapSize: 4,
        transparent: true,
        opacity: 0.85,
      }),
    );
    line.computeLineDistances();
    line.name = `boundary-${c.key}`;
    group.add(line);
  }
  return group;
}

/** 校区名称标签（Canvas 纹理 Sprite，悬浮于校区上方） */
export function createCampusLabels(campuses: CampusMeta[]): THREE.Group {
  const group = new THREE.Group();
  group.name = 'campus-labels';
  for (const c of campuses) {
    const [x0, z0, x1, z1] = c.extent;
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: makeLabelTexture(c.name),
        transparent: true,
        depthWrite: false,
      }),
    );
    const scale = 90;
    sprite.scale.set(scale, scale * 0.28, 1);
    sprite.position.set((x0 + x1) / 2, 46, (z0 + z1) / 2);
    sprite.name = `label-${c.key}`;
    group.add(sprite);
  }
  return group;
}

function makeLabelTexture(text: string): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 144;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgba(30, 34, 40, 0.82)';
  ctx.fillRect(6, 6, 500, 132);
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 3;
  ctx.strokeRect(6, 6, 500, 132);
  ctx.font = 'bold 64px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 74);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
