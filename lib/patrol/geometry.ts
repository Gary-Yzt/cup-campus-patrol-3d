/**
 * 几何层：footprint 三角化、道路条带、路径采样
 * 全部产出 Three.js BufferGeometry，按校区合并以控制 draw call。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Building3d, RoadSeg, Venue3d } from './types';

/**
 * 简易耳切三角化（footprint 已是简单多边形，OSM 拾取无自交）。
 * 契约：
 *   - 输出索引全部指向原始 ring（不因朝向调整而错位）；
 *   - 先去除重复/共线顶点，保证收敛、无退化三角形；
 *   - 耳切卡死（病态多边形）时强制裁剪 containment 最少的凸顶点，不用扇形兜底；
 *   - 任何输入下必然终止（guard + 强制裁剪），绝不死循环。
 */
export function triangulate(ring: [number, number][]): number[] {
  const n = ring.length;
  if (n < 3) return [];
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % n];
    area2 += x1 * z2 - x2 * z1;
  }
  if (Math.abs(area2) < 1e-12) return []; // 零面积多边形
  const sign = area2 > 0 ? 1 : -1; // 统一按 CCW 判定凸性（CW 输入取反）

  // 去重 + 去共线（保留原始索引；共线中点不影响形状）
  const keep: number[] = [];
  for (let i = 0; i < n; i++) {
    const c = ring[i];
    while (keep.length >= 2) {
      const a = ring[keep[keep.length - 2]];
      const b = ring[keep[keep.length - 1]];
      if (Math.hypot(c[0] - b[0], c[1] - b[1]) < 1e-9) {
        keep.pop(); // c 与 b 重复
        continue;
      }
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (Math.abs(cross) < 1e-12) {
        keep.pop(); // b 是共线中间点
        continue;
      }
      break;
    }
    if (keep.length === 1 && Math.hypot(c[0] - ring[keep[0]][0], c[1] - ring[keep[0]][1]) < 1e-9) continue;
    keep.push(i);
  }
  // 闭合处（首尾相接）再去一轮共线/重复
  while (keep.length > 3) {
    const L = keep.length;
    const a = ring[keep[L - 2]];
    const b = ring[keep[L - 1]];
    const c = ring[keep[0]];
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.hypot(c[0] - b[0], c[1] - b[1]) < 1e-9 || Math.abs(cross) < 1e-12) {
      keep.pop();
      continue;
    }
    const a2 = ring[keep[0]];
    const b2 = ring[keep[1]];
    const c2 = ring[keep[L - 1]];
    const cross2 = (b2[0] - a2[0]) * (c2[1] - a2[1]) - (b2[1] - a2[1]) * (c2[0] - a2[0]);
    if (Math.abs(cross2) < 1e-12) {
      keep.shift();
      continue;
    }
    break;
  }
  if (keep.length < 3) return [];
  const pts = keep.map((i) => ring[i]);
  const m = pts.length;
  if (m === 3) return [keep[0], keep[1], keep[2]];

  const idx: number[] = [];
  const remaining = Array.from({ length: m }, (_, i) => i);
  const convexAt = (i: number, len: number): boolean => {
    const prev = remaining[(i - 1 + len) % len];
    const next = remaining[(i + 1) % len];
    const a = pts[prev];
    const b = pts[remaining[i]];
    const c = pts[next];
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    return cross * sign > 1e-9;
  };
  const containmentHits = (i: number, len: number): number => {
    const prev = remaining[(i - 1 + len) % len];
    const next = remaining[(i + 1) % len];
    const a = pts[prev];
    const b = pts[remaining[i]];
    const c = pts[next];
    let hits = 0;
    for (const j of remaining) {
      if (j === prev || j === remaining[i] || j === next) continue;
      if (pointInTriangle(pts[j], a, b, c)) hits++;
    }
    return hits;
  };
  const emitEar = (i: number, len: number) => {
    const prev = remaining[(i - 1 + len) % len];
    const next = remaining[(i + 1) % len];
    idx.push(keep[prev], keep[remaining[i]], keep[next]);
    remaining.splice(i, 1);
  };

  let guard = 0;
  let scanFrom = 0;
  while (remaining.length > 3 && guard++ < m * m + 16) {
    const len = remaining.length;
    let clipped = false;
    for (let k = 0; k < len; k++) {
      const i = (scanFrom + k) % len;
      if (!convexAt(i, len) || containmentHits(i, len) > 0) continue;
      emitEar(i, len);
      scanFrom = i % remaining.length;
      clipped = true;
      break;
    }
    if (clipped) continue;
    // 耳切卡死：强制裁剪 containment 最少的凸顶点（避免扇形兜底的重叠三角形）
    let best = -1;
    let bestHits = Infinity;
    for (let i = 0; i < len; i++) {
      if (!convexAt(i, len)) continue;
      const hits = containmentHits(i, len);
      if (hits < bestHits) {
        bestHits = hits;
        best = i;
      }
    }
    if (best < 0) break; // 全 reflex：只能扇形兜底
    emitEar(best, len);
    scanFrom = best % remaining.length;
  }
  if (remaining.length === 3) {
    const a = pts[remaining[0]];
    const b = pts[remaining[1]];
    const c = pts[remaining[2]];
    if (Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) > 1e-12) {
      idx.push(keep[remaining[0]], keep[remaining[1]], keep[remaining[2]]);
    }
  } else if (remaining.length > 3) {
    for (let i = 1; i < remaining.length - 1; i++) {
      const a = pts[remaining[0]];
      const b = pts[remaining[i]];
      const c = pts[remaining[i + 1]];
      if (Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) < 1e-12) continue; // 扇形兜底跳过共线细片
      idx.push(keep[remaining[0]], keep[remaining[i]], keep[remaining[i + 1]]);
    }
  }
  return idx;
}

function pointInTriangle(
  p: [number, number],
  a: [number, number],
  b: [number, number],
  c: [number, number],
): boolean {
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/** 去掉 GeoJSON 常见的闭合重复点（首尾同点）；不改变其余顶点顺序 */
function stripClosingPoint(ring: [number, number][]): [number, number][] {
  if (ring.length > 1) {
    const [fx, fz] = ring[0];
    const [lx, lz] = ring[ring.length - 1];
    if (fx === lx && fz === lz) return ring.slice(0, -1);
  }
  return ring;
}

function signedArea2(ring: [number, number][]): number {
  let area2 = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    area2 += x1 * z2 - x2 * z1;
  }
  return area2;
}

export interface TriangulatedRings {
  /** 外环 + 各内环顺序拼接、已去掉闭合重复点的顶点 */
  points: [number, number][];
  /** 三角形索引，指向 points */
  indices: number[];
}

/**
 * 带洞多边形三角化：外环减内环。
 * three 的 ShapeUtils（内部 Earcut）负责把洞桥接进外环，返回的索引指向
 * points = [...外环, ...内环…]。无洞时走本文件的 triangulate，保持旧行为。
 */
export function triangulateWithHoles(
  outer: [number, number][],
  holes: [number, number][][] = [],
): TriangulatedRings {
  const outerRing = stripClosingPoint(outer);
  const holeRings = holes.map(stripClosingPoint).filter((h) => h.length >= 3);
  const points: [number, number][] = [...outerRing, ...holeRings.flat()];
  if (holeRings.length === 0) {
    return { points, indices: triangulate(outerRing) };
  }
  const faces = THREE.ShapeUtils.triangulateShape(
    outerRing.map(([x, z]) => new THREE.Vector2(x, z)),
    holeRings.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z))),
  );
  const indices: number[] = [];
  for (const face of faces) indices.push(face[0], face[1], face[2]);
  return { points, indices };
}

function sign(p: [number, number], a: [number, number], b: [number, number]): number {
  return (p[0] - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (p[1] - b[1]);
}

/**
 * footprint → 顶面 + 侧面（高度 height），Y 向上。
 * 关键：三角形绕序必须与法向一致，否则背面剔除会让屋顶/墙从外面看不见（"空壳"）。
 *   - 顶面逐三角形校正为 +Y 法向（cross2d < 0 对应 +Y）；
 *   - 侧墙按环的绕向（shoelace 符号）决定朝外法向，不再重复三角化背面。
 */
export function extrudeFootprint(ring: [number, number][], height: number): THREE.BufferGeometry {
  const n = ring.length;
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % n];
    area2 += x1 * z2 - x2 * z1;
  }
  const tri = triangulate(ring);
  // 顶面
  for (let i = 0; i < tri.length; i += 3) {
    const i0 = tri[i];
    let i1 = tri[i + 1];
    let i2 = tri[i + 2];
    const [ax, az] = ring[i0];
    const [bx, bz] = ring[i1];
    const [cx, cz] = ring[i2];
    if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) > 0) {
      const t = i1;
      i1 = i2;
      i2 = t;
    }
    for (const idx of [i0, i1, i2]) {
      const [x, z] = ring[idx];
      pos.push(x, height, z);
      nor.push(0, 1, 0);
      uv.push(x, z);
    }
  }
  // 侧面（单面朝外）：area2 > 0 时外法向为 (dz, -dx)，否则 (-dz, dx)
  const flip = area2 > 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-9) continue;
    const nx = (flip ? dz : -dz) / len;
    const nz = (flip ? -dx : dx) / len;
    // 两个三角形组成一面墙；绕序与 (nx,nz) 一致
    const quad = flip
      ? [a[0], 0, a[1], b[0], height, b[1], b[0], 0, b[1], a[0], 0, a[1], a[0], height, a[1], b[0], height, b[1]]
      : [a[0], 0, a[1], b[0], 0, b[1], b[0], height, b[1], a[0], 0, a[1], b[0], height, b[1], a[0], height, a[1]];
    for (let k = 0; k < 6; k++) {
      pos.push(quad[k * 3], quad[k * 3 + 1], quad[k * 3 + 2]);
      nor.push(nx, 0, nz);
      uv.push(k < 3 ? 0 : len, (k % 3) * height);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

export interface FootprintPartsOptions {
  /** 一张贴图代表多少米（默认 4 m 一个循环，配合 RepeatWrapping） */
  metersPerTile?: number;
  /** 屋顶颜色（写入顶点色；默认白） */
  roofColor?: THREE.ColorRepresentation;
  /** 内院/天井内环（洞）；缺省 = 实心。回字形楼屋顶与内墙由它生成 */
  holes?: [number, number][][];
}

export interface FootprintParts {
  roof: THREE.BufferGeometry;
  wall: THREE.BufferGeometry;
}

/**
 * footprint → 屋顶 / 侧墙两份几何（材质分离用）
 *   - 屋顶：法向 +Y，顶点色 = roofColor（顶点色合批 → 所有屋顶只需 1 个材质）
 *   - 侧墙：法向朝外，UV 按"边长/层高 ÷ metersPerTile"参数化并映射进图集槽位
 *   - holes：屋顶按外环减内环三角化；内环再生成一圈朝内院的内墙
 */
export function extrudeFootprintParts(
  ring: [number, number][],
  height: number,
  opts: FootprintPartsOptions = {},
): FootprintParts {
  const mpt = opts.metersPerTile ?? 4;
  const roofColor = new THREE.Color(opts.roofColor ?? 0xffffff);
  const outerRing = stripClosingPoint(ring);
  const holeRings = (opts.holes ?? []).map(stripClosingPoint).filter((h) => h.length >= 3);
  const { points, indices: tri } = triangulateWithHoles(outerRing, holeRings);

  // ---- 屋顶（外环减内环） ----
  const rPos: number[] = [];
  const rNor: number[] = [];
  const rUv: number[] = [];
  const rCol: number[] = [];
  for (let i = 0; i < tri.length; i += 3) {
    const i0 = tri[i];
    let i1 = tri[i + 1];
    let i2 = tri[i + 2];
    const [ax, az] = points[i0];
    const [bx, bz] = points[i1];
    const [cx, cz] = points[i2];
    if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) > 0) {
      const t = i1;
      i1 = i2;
      i2 = t;
    }
    for (const idx of [i0, i1, i2]) {
      const [x, z] = points[idx];
      rPos.push(x, height, z);
      rNor.push(0, 1, 0);
      rUv.push(x / mpt, z / mpt);
      rCol.push(roofColor.r, roofColor.g, roofColor.b);
    }
  }
  const roof = new THREE.BufferGeometry();
  roof.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
  roof.setAttribute('normal', new THREE.Float32BufferAttribute(rNor, 3));
  roof.setAttribute('uv', new THREE.Float32BufferAttribute(rUv, 2));
  roof.setAttribute('color', new THREE.Float32BufferAttribute(rCol, 3));

  // ---- 侧墙 ----
  const wPos: number[] = [];
  const wNor: number[] = [];
  const wUv: number[] = [];
  const emitRingWalls = (r: [number, number][], flip: boolean) => {
    let acc = 0;
    for (let i = 0; i < r.length; i++) {
      const a = r[i];
      const b = r[(i + 1) % r.length];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 1e-9) continue;
      const nx = (flip ? dz : -dz) / len;
      const nz = (flip ? -dx : dx) / len;
      const u0 = acc / mpt;
      const u1 = (acc + len) / mpt;
      const vTop = height / mpt;
      // 局部 uv（与顶点绕序一致）
      const local: [number, number][] = flip
        ? [[u0, 0], [u1, vTop], [u1, 0], [u0, 0], [u0, vTop], [u1, vTop]]
        : [[u0, 0], [u1, 0], [u1, vTop], [u0, 0], [u1, vTop], [u0, vTop]];
      const quad = flip
        ? [a[0], 0, a[1], b[0], height, b[1], b[0], 0, b[1], a[0], 0, a[1], a[0], height, a[1], b[0], height, b[1]]
        : [a[0], 0, a[1], b[0], 0, b[1], b[0], height, b[1], a[0], 0, a[1], b[0], height, b[1], a[0], height, a[1]];
      for (let k = 0; k < 6; k++) {
        wPos.push(quad[k * 3], quad[k * 3 + 1], quad[k * 3 + 2]);
        wNor.push(nx, 0, nz);
        wUv.push(local[k][0], local[k][1]);
      }
      acc += len;
    }
  };
  // 外环：法向朝外（沿用旧绕向约定）；内环：法向朝内院（即朝洞内）
  emitRingWalls(outerRing, signedArea2(outerRing) > 0);
  for (const h of holeRings) emitRingWalls(h, signedArea2(h) < 0);

  const wall = new THREE.BufferGeometry();
  wall.setAttribute('position', new THREE.Float32BufferAttribute(wPos, 3));
  wall.setAttribute('normal', new THREE.Float32BufferAttribute(wNor, 3));
  wall.setAttribute('uv', new THREE.Float32BufferAttribute(wUv, 2));
  return { roof, wall };
}

/**
 * footprint → 平地贴片（y = 0）
 * 必须逐三角形校正绕序：顺时针 footprint 若不校正，法向朝下会被背面剔除（面直接"消失"）
 */
export function flatFootprint(ring: [number, number][], y = 0.05): THREE.BufferGeometry {
  const tri = triangulate(ring);
  const pos: number[] = [];
  const nor: number[] = [];
  for (let i = 0; i < tri.length; i += 3) {
    const i0 = tri[i];
    let i1 = tri[i + 1];
    let i2 = tri[i + 2];
    const [ax, az] = ring[i0];
    const [bx, bz] = ring[i1];
    const [cx, cz] = ring[i2];
    if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) > 0) {
      const t = i1;
      i1 = i2;
      i2 = t;
    }
    for (const idx of [i0, i1, i2]) {
      pos.push(ring[idx][0], y, ring[idx][1]);
      nor.push(0, 1, 0);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

/** footprint → 带自定义 UV 的平地贴片（用于场地贴图：田径场 / 广场） */
export function flatFootprintUV(
  ring: [number, number][],
  y: number,
  project: (x: number, z: number) => [number, number],
): THREE.BufferGeometry {
  const tri = triangulate(ring);
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  for (let i = 0; i < tri.length; i += 3) {
    const i0 = tri[i];
    let i1 = tri[i + 1];
    let i2 = tri[i + 2];
    const [ax, az] = ring[i0];
    const [bx, bz] = ring[i1];
    const [cx, cz] = ring[i2];
    if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) > 0) {
      const t = i1;
      i1 = i2;
      i2 = t;
    }
    for (const idx of [i0, i1, i2]) {
      const [x, z] = ring[idx];
      pos.push(x, y, z);
      nor.push(0, 1, 0);
      const [u, v] = project(x, z);
      uv.push(u, v);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

/**
 * 道路折线 → 一条连续路面（斜接 miter，无圆盘）
 *
 * 之前用「每段四边形 + 每个顶点一个 CircleGeometry 圆盘」补拐角，
 * 纯色材质下看不出，但铺了沥青贴图后圆盘的三角形更小、mipmap 更模糊，
 * 每个折点都会显出一个正十边形 —— 远看像一排井盖。
 * 这里改成标准的 polyline offset：每个顶点算左右偏移（拐角用角平分线斜接），
 * 整条路是一个连续三角带，拐角处天然闭合、UV 世界坐标连续。
 */
export function roadRibbonMiter(
  line: [number, number][],
  width: number,
  yBase = 0.12,
  maxMiter = 2.5,
): THREE.BufferGeometry {
  const half = Math.max(width / 2, 0.4);
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];

  // 去掉重复点；闭合环只保留一个首尾点，避免零长线段和接缝。
  const points: [number, number][] = [];
  for (const p of line) {
    const prev = points[points.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-6) points.push(p);
  }
  const closed =
    points.length > 2 &&
    Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]) < 1e-6;
  if (closed) points.pop();
  const n = points.length;
  if (n < 2) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    return empty;
  }

  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    let nx: number;
    let nz: number;
    if (!closed && (i === 0 || i === n - 1)) {
      const j = i === 0 ? 1 : n - 1;
      const k = i === 0 ? 0 : n - 2;
      const dx = points[j][0] - points[k][0];
      const dz = points[j][1] - points[k][1];
      const len = Math.hypot(dx, dz) || 1;
      nx = -dz / len;
      nz = dx / len;
    } else {
      const prev = points[(i - 1 + n) % n];
      const next = points[(i + 1) % n];
      const d0x = points[i][0] - prev[0];
      const d0z = points[i][1] - prev[1];
      const l0 = Math.hypot(d0x, d0z) || 1;
      const d1x = next[0] - points[i][0];
      const d1z = next[1] - points[i][1];
      const l1 = Math.hypot(d1x, d1z) || 1;
      const n0x = -d0z / l0;
      const n0z = d0x / l0;
      const n1x = -d1z / l1;
      const n1z = d1x / l1;
      let mx = n0x + n1x;
      let mz = n0z + n1z;
      const ml = Math.hypot(mx, mz);
      if (ml < 1e-6) {
        nx = n0x;
        nz = n0z;
      } else {
        mx /= ml;
        mz /= ml;
        const cos = mx * n0x + mz * n0z;
        const scale = Math.min(1 / Math.max(cos, 1 / maxMiter), maxMiter);
        nx = mx * scale;
        nz = mz * scale;
      }
    }
    left.push([points[i][0] + nx * half, points[i][1] + nz * half]);
    right.push([points[i][0] - nx * half, points[i][1] - nz * half]);
  }

  const push = (p: [number, number]) => {
    pos.push(p[0], yBase, p[1]);
    nor.push(0, 1, 0);
    uv.push(p[0] / 4, p[1] / 4);
  };
  const segmentCount = closed ? n : n - 1;
  const pushTriangle = (a: [number, number], b: [number, number], c: [number, number]) => {
    // 急弯或短边的斜接可能让顶点顺序反转；逐三角形校正，确保几何法线始终 +Y。
    const cross2d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(cross2d) < 1e-9) return;
    if (cross2d < 0) {
      push(a); push(b); push(c);
    } else {
      push(a); push(c); push(b);
    }
  };
  for (let i = 0; i < segmentCount; i++) {
    const j = (i + 1) % n;
    const aL = left[i];
    const aR = right[i];
    const bL = left[j];
    const bR = right[j];
    pushTriangle(aR, bL, bR);
    pushTriangle(aR, aL, bL);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

/**
 * 道路折线 → 连续路面（条带 + 顶点圆盘）
 * 圆盘同时充当「圆角」和「路口填缝」：两条路交叉处由两个圆盘自然融合，
 * 不再出现每段独立四边形留下的扇形缺口。圆盘比条带抬 4 mm，避免共面闪烁。
 */
export function roadStroke(
  line: [number, number][],
  width: number,
  yBase = 0.12,
  capSegments = 10,
): THREE.BufferGeometry {
  const geos: THREE.BufferGeometry[] = [];
  const half = Math.max(width / 2, 0.4);

  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    const nx = (dz / len) * half;
    const nz = (-dx / len) * half;
    const pos = [
      a[0] - nx, yBase, a[1] - nz,
      a[0] + nx, yBase, a[1] + nz,
      b[0] + nx, yBase, b[1] + nz,
      a[0] - nx, yBase, a[1] - nz,
      b[0] + nx, yBase, b[1] + nz,
      b[0] - nx, yBase, b[1] - nz,
    ];
    const nor: number[] = [];
    for (let k = 0; k < 6; k++) nor.push(0, 1, 0);
    // 世界坐标 UV（4 m 一格）：所有条带/圆盘共用同一张纹理，接缝处天然连续
    const uv: number[] = [];
    for (let k = 0; k < 6; k++) uv.push(pos[k * 3] / 4, pos[k * 3 + 2] / 4);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geos.push(g);
  }

  for (const [x, z] of line) {
    const cSrc = new THREE.CircleGeometry(half, capSegments);
    cSrc.rotateX(-Math.PI / 2);
    cSrc.translate(x, yBase + 0.004, z);
    // CircleGeometry 自带 index，而条带没有；mergeGeometries 要求两者一致，
    // 不展开会把整条路合并成 null（路面直接消失）。统一为非索引。
    const c = cSrc.index ? cSrc.toNonIndexed() : cSrc;
    if (c !== cSrc) cSrc.dispose();
    // 圆盘同样用世界坐标 UV，与条带完全对齐
    const cp = c.getAttribute('position');
    const cuv = new Float32Array(cp.count * 2);
    for (let i = 0; i < cp.count; i++) {
      cuv[i * 2] = cp.getX(i) / 4;
      cuv[i * 2 + 1] = cp.getZ(i) / 4;
    }
    c.setAttribute('uv', new THREE.BufferAttribute(cuv, 2));
    geos.push(c);
  }

  if (geos.length === 0) return new THREE.BufferGeometry();
  const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
  if (geos.length > 1) for (const g of geos) g.dispose();
  return merged ?? new THREE.BufferGeometry();
}

/** 道路折线 → 条带几何（宽度 width，y 抬高 yBase） */
export function roadRibbon(line: [number, number][], width: number, yBase = 0.12): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    const nx = (dz / len) * (width / 2);
    const nz = (-dx / len) * (width / 2);
    const quad = [
      a[0] - nx, yBase, a[1] - nz,
      a[0] + nx, yBase, a[1] + nz,
      b[0] + nx, yBase, b[1] + nz,
      a[0] - nx, yBase, a[1] - nz,
      b[0] + nx, yBase, b[1] + nz,
      b[0] - nx, yBase, b[1] - nz,
    ];
    for (let k = 0; k < 6; k++) {
      pos.push(quad[k * 3], quad[k * 3 + 1], quad[k * 3 + 2]);
      nor.push(0, 1, 0);
      uv.push(k % 2 === 0 ? acc : acc + len, k < 3 ? 0 : width);
    }
    acc += len;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

/** 折线 → 管线段几何（路线高亮，悬空高度 yBase） */
export function pathTube(line: [number, number][], radius: number, yBase = 0.35): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(
    line.map(([x, z]) => new THREE.Vector3(x, yBase, z)),
    false,
    'catmullrom',
    0.1,
  );
  return new THREE.TubeGeometry(curve, Math.max(8, line.length * 2), radius, 6, false);
}

/** 折线按弧长均匀采样（供机器人沿线移动） */
export function resamplePath(line: [number, number][], step = 2.0): [number, number][] {
  if (line.length < 2) return line;
  const out: [number, number][] = [line[0]];
  let carry = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (seg < 1e-6) continue;
    let t = step - carry;
    while (t < seg) {
      const k = t / seg;
      out.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
      t += step;
    }
    carry = (carry + seg) % step;
  }
  const last = line[line.length - 1];
  const tail = out[out.length - 1];
  if (Math.hypot(tail[0] - last[0], tail[1] - last[1]) > 1e-3) out.push(last);
  return out;
}

/** 折线总长（米） */
export function pathLength(line: [number, number][]): number {
  let s = 0;
  for (let i = 0; i < line.length - 1; i++) {
    s += Math.hypot(line[i + 1][0] - line[i][0], line[i + 1][1] - line[i][1]);
  }
  return s;
}

/** 按校区合并几何（同材质只留一个 draw call） */
export function mergeByCampus<T extends { campus: string }>(
  items: T[],
  build: (item: T) => THREE.BufferGeometry | null,
): Map<string, THREE.BufferGeometry> {
  const out = new Map<string, THREE.BufferGeometry>();
  const buckets = new Map<string, THREE.BufferGeometry[]>();
  for (const it of items) {
    const g = build(it);
    if (!g) continue;
    const arr = buckets.get(it.campus) ?? [];
    arr.push(g);
    buckets.set(it.campus, arr);
  }
  for (const [k, arr] of buckets) {
    const merged = mergeGeometries(arr, false);
    arr.forEach((g) => g.dispose());
    if (merged) out.set(k, merged);
  }
  return out;
}

export { pathLength as pathLen };
export type { Building3d, RoadSeg, Venue3d };
