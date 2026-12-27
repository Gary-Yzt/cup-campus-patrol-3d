/**
 * 校园行人（学生）——纯逻辑层，不依赖 three，可在 node 里直接跑。
 *
 * 三种状态（本人 2026-11-13 定的规则）：
 * - 站立：靠教学楼，可以不在路上，数量最少
 * - 行走：只能在道路上，数量最多
 * - 奔跑：只由「运动服」学生承担，在北校红旗操场绕圈逆时针慢跑，数量最少
 *
 * 设计取舍：
 * 1. 位置全部由「路径 + 弧长」决定，不存自由坐标 → 学生永远贴着路走，不会抄近路穿楼
 * 2. 行走路径在生成阶段就向路侧偏移 1.2 m（走人行道，不站马路中间）
 * 3. 避让机器狗是「横向让位」而不是停住：路上停住会挡住后面的行人
 * 4. 所有随机数走同一个种子，同密度同种子得到同一批学生（可复算、可测试）
 */

import type {
  Building3d,
  CampusGraph,
  CampusKey,
  PavedArea,
  RoadSeg,
  Venue3d,
} from './types';

export type StudentDensity = 'none' | 'low' | 'medium' | 'high' | 'extreme';

export type StudentMode = 'stand' | 'walk' | 'run';

export type StudentModelId =
  | 'girl-blonde'
  | 'girl-beret'
  | 'boy-plain'
  | 'boy-backpack'
  | 'girl-sport'
  | 'boy-sport';

export const STUDENT_MODEL_IDS: StudentModelId[] = [
  'girl-blonde',
  'girl-beret',
  'boy-plain',
  'boy-backpack',
  'girl-sport',
  'boy-sport',
];

/** 高人流的人数基线；极高 = 高 × 2，中 = 高的一半，低 = 再一半，无 = 0 */
export const STUDENT_QUOTA: Record<StudentDensity, Record<CampusKey, number>> = {
  none: { north: 0, south: 0, east: 0 },
  low: { north: 12, south: 8, east: 4 },
  medium: { north: 24, south: 16, east: 8 },
  high: { north: 48, south: 32, east: 16 },
  extreme: { north: 96, south: 64, east: 32 },
};

/** 三种状态的人数占比（奔跑只在有操场的校区、且只由运动服学生承担） */
export const STUDENT_RATIO = { run: 0.12, stand: 0.28 } as const;

/** 移动速度（m/s）：按常理固定，不随人流密度变化 */
export const STUDENT_SPEED = {
  walkMin: 1.05,
  walkMax: 1.35,
  runMin: 2.6,
  runMax: 3.0,
} as const;

/** 机器狗避让参数 */
export const STUDENT_AVOID = {
  /** 进入这个距离开始侧让（m） */
  radiusM: 3.2,
  /** 最大横向让位（m） */
  maxLateralM: 1.5,
  /** 小于这个距离大幅减速（m） */
  slowM: 1.4,
  /** 让位平滑时间常数（s） */
  smoothS: 0.35,
  /** 站立学生被靠近时挪开的距离（m） */
  standShiftM: 0.9,
} as const;

/**
 * 行人小交通规则参数（学生之间轻量避碰）。
 * 全部纯数值、无随机：同 seed 同 dt 序列逐位可复算。
 */
export const STUDENT_SOCIAL = {
  /** 行走分向靠右的横向偏移（m） */
  laneM: 0.45,
  /** 距 link/路径端点多少米内平滑收回车道偏移到 0（m） */
  laneFadeM: 3.0,
  /** 同向跟驰观察前距（m） */
  lookAheadM: 2.2,
  /** 前后/相邻学生中心最小间距（m） */
  minGapM: 0.85,
  /**
   * 安全身体净距下限（m，< minGapM）。
   * 仅用于初始就已重叠/过近（初始中心距 < minGapM）的站-行/行-行对逃生：
   * 允许在中心距不低于 min(当前距, hardClearanceM) 的前提下继续走动，避免整帧回退永久冻结。
   */
  hardClearanceM: 0.6,
  /** 无横向分离时对向/交叉让行距离（m） */
  yieldDistM: 1.5,
  /** 同向跟驰横向偏差阈值（m） */
  followLateralM: 0.9,
  /** 判定同向的行进方向点积阈值（cos≈37°，避免把 45° 汇入当同车道跟驰） */
  followSameDirDot: 0.8,
  /** 对向/交叉进入 minGap 的预测时间窗口（s） */
  yieldHorizonS: 2.5,
  /** 站立避让：前方观察距离（m） */
  standLookAheadM: 1.2,
  /** 站立避让：横向触发宽度（m，至少覆盖 minGapM，初始过近时也能触发绕让） */
  standLateralM: 0.85,
  /** 社交横向偏移平滑时间常数（s） */
  lateralSmoothS: 0.2,
  /** 端点前社交侧让/靠右补偿的收回距离（m，保证换路端点横向偏移为 0） */
  lateralFadeM: 0.1,
  /** 折线尖角处法线平滑半径（m，避免横向偏移在顶点跳变） */
  cornerBlendM: 0.6,
  /** 轻量空间网格边长（m） */
  gridCellM: 3.0,
  /** 大 dt 内部推进子步最大单步位移（m） */
  maxSubstepM: 0.25,
  /** 绕让静止者：靠道路一侧最大横向偏移（m，另一侧仍为 laneM） */
  sidestepM: 0.9,
  /** 绕让静止者：前方锥观察距离（m） */
  sidestepLookM: 1.6,
  /** 绕让静止者：横向触发宽度（m） */
  sidestepLateralM: 1.0,
  /** 绕让静止者：横向净距在 pairGap 之上的安全余量（m） */
  sidestepMarginM: 0.03,
  /** 实际速度低于该值视为静止（m/s） */
  stillSpeedEps: 0.15,
  /** 移动者连续静止达到该秒数后按静止障碍处理（s） */
  stillHalfS: 0.5,
  /** 让行者距预测冲突点剩余距离小于该值时不主动停（先出后进，m） */
  holdDistM: 0.6,
  /** 连续让行等待上限，超过后不再让行防饿死（s） */
  yieldMaxS: 6.0,
  /** 硬间距分级：对方沿我行进方向 along < -behindAlongM 视为在身后（m） */
  behindAlongM: 0.05,
  /** 被静止者挡住且自己连续静止达到该秒数后按 hardClearanceM 保活（s） */
  patienceS: 5.0,
  /** 触发保活后放宽净距的持续时间（s，足够贴近绕过静止者；期间仍 ≥ hardClearanceM） */
  patienceHoldS: 2.5,
  /** 路口盒深度（m：link 末端前多少米算盒内） */
  junctionBoxM: 2.5,
  /** 路口盒外停止线连续等待的饥饿例外阈值（s） */
  boxMaxWaitS: 8.0,
  /** 出口走廊检查长度（m，沿出口 link 入口起算） */
  exitClearM: 1.5,
  /** 出口走廊静止者检查半径（m） */
  exitClearRadiusM: 0.7,
} as const;

export interface StudentSpec {
  id: number;
  campus: CampusKey;
  mode: StudentMode;
  model: StudentModelId;
  /** 行走/奔跑的折线（已含路侧偏移）；站立为空数组 */
  path: [number, number][];
  /** 是否为闭环（奔跑绕圈） */
  closed: boolean;
  /** 初始弧长 */
  s0: number;
  /** 基准速度 m/s；站立为 0 */
  speed: number;
  /** 站立点 / 初始位置 */
  x: number;
  z: number;
  /** 初始朝向（弧度，模型正面朝 +Z） */
  yaw: number;
  /** 初始行进方向：+1 沿折线正序，-1 逆序（行走时随机；奔跑固定正序） */
  dir: 1 | -1;
  /** 行走学生初始所在道路 id（仅行走有） */
  roadId?: string;
  /** 行走学生初始朝向的道路规范端点：0=line[0] 侧，1=line[last] 侧 */
  roadEnd?: 0 | 1;
  /** 动作相位 0~1，避免所有人同步抬腿 */
  phase: number;
}

export interface StudentState extends StudentSpec {
  /** 折线累计弧长 */
  cum: number[];
  total: number;
  s: number;
  dir: 1 | -1;
  /** 当前所在道路 id（行走换路后同步更新；奔跑/站立无） */
  roadId?: string;
  /** 当前路径朝向的道路规范端点：0=向 line[0] 侧，1=向 line[last] 侧 */
  roadEnd: 0 | 1;
  /** 行走学生当前所在的 link id（有换路网络时才有） */
  linkId?: string;
  /** 当前 path 是否沿 link 的规范方向（1=start→end，0=end→start） */
  linkForward: 0 | 1;
  /** 当前 path 开头连接段（旧端点到新 link 入口）的长度（m），用于映射 link 安全区间 */
  linkConnectorM: number;
  /** 已完成的换路次数（确定性选路哈希的一部分） */
  switchCount: number;
  /** 换路冷却剩余秒数（仅行走） */
  switchCooldownS: number;
  /** 上一条 link，避免在路口立即原路返回 */
  prevLinkId?: string;
  /** 当前实际位置与朝向 */
  cx: number;
  cz: number;
  cyaw: number;
  /** 避让横向偏移（沿路径左法线为正，仅机器狗避让；语义保持不变） */
  avoid: number;
  /** 分向靠右车道/社交侧让后的基础横向偏移（沿路径左法线为正，最终总横向 = lane + avoid） */
  lane: number;
  /** 社交侧让分量（平滑状态，用于保持靠右/远离站立者/让开冲突对象） */
  social: number;
  /**
   * 固定的避让侧（+1 左 / -1 右）。
   * 必须有滞回，否则狗正好走在路中心线上时，法线投影每帧在 ±0 附近抖动，
   * 人会左右抽搐（实测 0.5 s 内来回 4 次）。
   */
  avoidSide: 1 | -1;
  /** 站立者的基础点与挪动位移 */
  baseX: number;
  baseZ: number;
  ox: number;
  oz: number;
  /** 折返转身剩余时间（s） */
  turnS: number;
  /** 站立者轻微摆动的累计时间 */
  idleT: number;
  /** 上一子步实际沿路径前进速度（m/s，初始 = speed） */
  curSpeed: number;
  /** 连续「实际速度 < stillSpeedEps」的秒数，一旦移动清零（s） */
  stillS: number;
  /** 连续让行等待的秒数（s，仅内部用于防饿死） */
  yieldS: number;
  /** 保活放宽剩余秒数（s，仍由 hardClearanceM 兜底不重叠） */
  patientS: number;
  /** 当前 link 是否由「同路直行切点」进入（进入端无需把车道偏移收回 0） */
  throughStart: boolean;
  /** 路口盒：当前所在盒的 node key（null=不在盒内） */
  boxNode: string | null;
  /** 路口盒：进入该盒时的来向 link id */
  boxFrom: string | null;
  /** 路口盒：在停止线外被闸门连续拦下的秒数 */
  holdS: number;
  /** 路口盒：刚换路后仍占用的「起点盒」node/来向（走出后清空） */
  boxStartNode: string | null;
  boxStartFrom: string | null;
}

/* ───────────── 小工具 ───────────── */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 射线法：点是否在多边形内 */
export function pointInRing(x: number, z: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** 点到线段距离 */
export function distToSegment(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 <= 1e-12) return Math.hypot(px - ax, pz - az);
  let t = ((px - ax) * dx + (pz - az) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

/** 点到折线距离 */
export function distToPolyline(px: number, pz: number, line: [number, number][]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const d = distToSegment(px, pz, line[i][0], line[i][1], line[i + 1][0], line[i + 1][1]);
    if (d < best) best = d;
  }
  return line.length === 1 ? Math.hypot(px - line[0][0], pz - line[0][1]) : best;
}

/** 路径穿楼判定采样步长（m）：0.1 m 能抓住 2 m 采样漏掉的窄角/擦边 */
export const BUILDING_SAMPLE_M = 0.1;

/** 建筑轮廓包围盒缓存：严格 0.1 m 采样时先做廉价 bbox 排除 */
const buildingBBoxCache = new WeakMap<Building3d, [number, number, number, number]>();

function buildingBBox(b: Building3d): [number, number, number, number] {
  const cached = buildingBBoxCache.get(b);
  if (cached) return cached;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of b.footprint) {
    if (x < minX) minX = x;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (z > maxZ) maxZ = z;
  }
  const box: [number, number, number, number] = [minX, minZ, maxX, maxZ];
  buildingBBoxCache.set(b, box);
  return box;
}

function pointInHole(x: number, z: number, b: Building3d): boolean {
  for (const h of b.holes ?? []) {
    if (h.length >= 3 && pointInRing(x, z, h)) return true;
  }
  return false;
}

function pointInBuilding(x: number, z: number, b: Building3d): boolean {
  const [minX, minZ, maxX, maxZ] = buildingBBox(b);
  if (x < minX || x > maxX || z < minZ || z > maxZ) return false;
  // 外环减内环：内院里是空地，不算在楼里（学生/路径可以进入天井）
  return pointInRing(x, z, b.footprint) && !pointInHole(x, z, b);
}

/** 折线是否穿过任何建筑（按 0.1 m 采样做点内判定；回字形楼扣掉内院） */
export function polylineHitsBuildings(
  line: [number, number][],
  buildings: Building3d[],
  stepM = BUILDING_SAMPLE_M,
): boolean {
  const step = Math.max(0.02, stepM);
  const boxes = buildings
    .filter((b) => b.area_m2 >= 20)
    .map((b) => ({ b, box: buildingBBox(b) }));
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const x = ax + (bx - ax) * t;
      const z = az + (bz - az) * t;
      for (const { b, box } of boxes) {
        if (x < box[0] || x > box[2] || z < box[1] || z > box[3]) continue;
        if (pointInBuilding(x, z, b)) return true;
      }
    }
  }
  return false;
}

/** 点到最近建筑轮廓的距离（只算有体积的楼；内院按内墙算，天井里不算贴着外墙） */
export function clearanceToBuildings(
  x: number,
  z: number,
  buildings: Building3d[],
): number {
  let best = Infinity;
  for (const b of buildings) {
    if (b.area_m2 < 20) continue;
    const [minX, minZ, maxX, maxZ] = buildingBBox(b);
    const bdx = x < minX ? minX - x : x > maxX ? x - maxX : 0;
    const bdz = z < minZ ? minZ - z : z > maxZ ? z - maxZ : 0;
    if (bdx * bdx + bdz * bdz >= best * best) continue;
    for (const ring of [b.footprint, ...(b.holes ?? [])]) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const c = ring[(i + 1) % ring.length];
        const d = distToSegment(x, z, a[0], a[1], c[0], c[1]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

/** 折线向左侧偏移 d 米（每个顶点按相邻两段平均法线，端点用单段法线） */
export function offsetPolyline(line: [number, number][], d: number): [number, number][] {
  const n = line.length;
  if (n < 2 || Math.abs(d) < 1e-6) return line.map((p) => [p[0], p[1]] as [number, number]);
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    let tx: number;
    let tz: number;
    if (i === 0) {
      tx = line[1][0] - line[0][0];
      tz = line[1][1] - line[0][1];
    } else if (i === n - 1) {
      tx = line[n - 1][0] - line[n - 2][0];
      tz = line[n - 1][1] - line[n - 2][1];
    } else {
      const ax = line[i][0] - line[i - 1][0];
      const az = line[i][1] - line[i - 1][1];
      const bx = line[i + 1][0] - line[i][0];
      const bz = line[i + 1][1] - line[i][1];
      const la = Math.hypot(ax, az) || 1;
      const lb = Math.hypot(bx, bz) || 1;
      tx = ax / la + bx / lb;
      tz = az / la + bz / lb;
    }
    const lt = Math.hypot(tx, tz) || 1;
    const nx = -tz / lt;
    const nz = tx / lt;
    out.push([line[i][0] + nx * d, line[i][1] + nz * d]);
  }
  return out;
}

/** 累计弧长表 */
export function cumulative(path: [number, number][]): number[] {
  const cum = [0];
  for (let i = 1; i < path.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  }
  return cum;
}

/** 按弧长取点与切线；s 超出范围时按闭合/端点夹取 */
export function samplePath(
  path: [number, number][],
  cum: number[],
  s: number,
  closed: boolean,
): { x: number; z: number; tx: number; tz: number } {
  const total = cum[cum.length - 1];
  let u = s;
  if (closed) {
    u = ((u % total) + total) % total;
  } else {
    u = Math.max(0, Math.min(total, u));
  }
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] <= u) i++;
  const segLen = cum[i + 1] - cum[i] || 1;
  const t = (u - cum[i]) / segLen;
  const [ax, az] = path[i];
  const [bx, bz] = path[i + 1];
  return {
    x: ax + (bx - ax) * t,
    z: az + (bz - az) * t,
    tx: (bx - ax) / segLen,
    tz: (bz - az) / segLen,
  };
}

/* ───────────── 操场圈 ───────────── */

export interface Obb {
  cx: number;
  cz: number;
  /** 长轴方向（弧度，单位向量 = (cos, sin) 在 x/z 平面） */
  angle: number;
  halfL: number;
  halfW: number;
}

/** 最小面积包围盒（0.5° 粗扫足够，跑一次只要几毫秒） */
export function footprintObb(ring: [number, number][]): Obb {
  let best: { area: number; angle: number; halfL: number; halfW: number; cu: number; cv: number } | null =
    null;
  for (let k = 0; k < 360; k++) {
    const a = (k * Math.PI) / 360;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const [x, z] of ring) {
      const u = x * ca + z * sa;
      const v = -x * sa + z * ca;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const area = (uMax - uMin) * (vMax - vMin);
    if (!best || area < best.area) {
      best = {
        area,
        angle: a,
        halfL: (uMax - uMin) / 2,
        halfW: (vMax - vMin) / 2,
        cu: (uMax + uMin) / 2,
        cv: (vMax + vMin) / 2,
      };
    }
  }
  const b = best!;
  // 长轴不一定落在 angle 方向：若宽度更大就转 90°
  let angle = b.angle;
  let halfL = b.halfL;
  let halfW = b.halfW;
  if (halfW > halfL) {
    angle += Math.PI / 2;
    [halfL, halfW] = [halfW, halfL];
  }
  const ca = Math.cos(b.angle);
  const sa = Math.sin(b.angle);
  const cx = b.cu * ca - b.cv * sa;
  const cz = b.cu * sa + b.cv * ca;
  return { cx, cz, angle, halfL, halfW };
}

/**
 * 操场跑道中线圈（体育场形：两条直道 + 两个半圆）。
 * insetM = 从场地外缘往里缩多少米（跑道宽约 9~10 m，取 6 m 落在跑道中间）。
 */
export function stadiumLoop(footprint: [number, number][], insetM: number): [number, number][] {
  const obb = footprintObb(footprint);
  const r = Math.max(4, obb.halfW - insetM);
  const s = Math.max(0, obb.halfL - obb.halfW);
  const straight = 10;
  const arc = 18;
  const local: [number, number][] = [];
  for (let i = 0; i < straight; i++) {
    const t = i / straight;
    local.push([-s + 2 * s * t, r]);
  }
  for (let i = 0; i < arc; i++) {
    const t = (Math.PI * i) / arc;
    local.push([s + r * Math.sin(t), r * Math.cos(t)]);
  }
  for (let i = 0; i < straight; i++) {
    const t = i / straight;
    local.push([s - 2 * s * t, -r]);
  }
  for (let i = 0; i < arc; i++) {
    const t = (Math.PI * i) / arc;
    local.push([-s - r * Math.sin(t), -r * Math.cos(t)]);
  }
  const ca = Math.cos(obb.angle);
  const sa = Math.sin(obb.angle);
  const world = local.map(([u, v]) => [obb.cx + u * ca - v * sa, obb.cz + u * sa + v * ca] as [number, number]);

  // 统一成「地图俯视逆时针」：屏幕坐标 (x, -z) 下的有向面积为正
  let area2 = 0;
  for (let i = 0; i < world.length; i++) {
    const [x1, z1] = world[i];
    const [x2, z2] = world[(i + 1) % world.length];
    area2 += x1 * -z2 - x2 * -z1;
  }
  if (area2 < 0) world.reverse();
  world.push([world[0][0], world[0][1]]);
  return world;
}

/* ───────────── 行走路网（link 网络） ───────────── */

/** 可走的整条道路（人行道已按 1.2 m 侧偏） */
export interface WalkRoad {
  id: string;
  campus: CampusKey;
  /** 道路中心线 */
  center: [number, number][];
  /** 人行道折线（中心线左侧 1.2 m） */
  line: [number, number][];
  cum: number[];
  total: number;
  /** 原始道路长度，保持现有「按长度降序」的撒点顺序 */
  len: number;
  width: number;
}

/** 一段 link：同一 offset 折线上两个 graph 节点之间的子折线 */
export interface WalkLink {
  id: string;
  roadId: string;
  campus: CampusKey;
  line: [number, number][];
  cum: number[];
  total: number;
  /** 在 offset 人行道累计弧长上的起止 */
  roadStartS: number;
  roadEndS: number;
  /** 两端节点（cluster 的 canonical key） */
  startNode: string;
  endNode: string;
  /** 同一 cut 聚类里的全部节点别名（重复节点用） */
  startAliases: string[];
  endAliases: string[];
  /** 端点处横向避让的安全区间（沿法线，米） */
  safeAvoidStart: [number, number];
  safeAvoidEnd: [number, number];
  /** 整条 link 0.1 m 采样的安全横向区间（沿左法线，米）：运行时总横向偏移夹在这里 */
  safeS: number[];
  safeMin: number[];
  safeMax: number[];
}

export interface WalkTurn {
  fromLinkId: string;
  toLinkId: string;
  from: [number, number];
  to: [number, number];
  safe: boolean;
}

export interface StudentWalkNetwork {
  /** `${campus}:${roadId}` -> 整条人行道 */
  roads: Map<string, WalkRoad>;
  /** link id -> link */
  links: Map<string, WalkLink>;
  /** `${campus}:${roadId}` -> 按 offset 顺序排列的 link */
  roadLinks: Map<string, WalkLink[]>;
  /** 节点 key -> incident link ids（重复节点别名都登记） */
  nodeLinks: Map<string, string[]>;
  /** 所有不同道路的有向路口对（同路直行不进这里） */
  turns: WalkTurn[];
  /** 不能安全转向的 `${fromLinkId}>${toLinkId}` */
  unsafeTurns: Set<string>;
}

const MIN_CUT_GAP_M = 0.5;
const MIN_LINK_M = 0.5;
const MIN_TURN_TAIL_M = 3;
const JUNCTION_AVOID_FADE_M = 4;
const JUNCTION_AVOID_CLAMP_M = 1;
const AVOID_SWITCH_EPS = 0.05;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep01(t: number): number {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
}

/** 32 位 FNV-1a：运行时选路用，不读全局随机流 */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function reversePolyline(line: [number, number][]): [number, number][] {
  return line
    .slice()
    .reverse()
    .map((p) => [p[0], p[1]] as [number, number]);
}

function nodeKeyOf(campus: CampusKey, nodeId: string): string {
  return `node:${campus}:${nodeId}`;
}

function endpointKeyOf(campus: CampusKey, roadId: string, end: 0 | 1): string {
  return `end:${campus}:${roadId}:${end}`;
}

/** 点在线段/折线上的最近点，返回段号与段内参数 */
function nearestOnPolyline(
  px: number,
  pz: number,
  line: [number, number][],
): { dist: number; seg: number; t: number; x: number; z: number } {
  let best = { dist: Infinity, seg: 0, t: 0, x: px, z: pz };
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let t = len2 <= 1e-12 ? 0 : ((px - ax) * dx + (pz - az) * dz) / len2;
    t = Math.max(0, Math.min(1, t));
    const x = ax + dx * t;
    const z = az + dz * t;
    const dist = Math.hypot(px - x, pz - z);
    if (dist < best.dist) best = { dist, seg: i, t, x, z };
  }
  return best;
}

/** 截取 offset 折线 [s0,s1] 的一段，并保留中间顶点 */
function slicePolyline(
  line: [number, number][],
  cum: number[],
  s0: number,
  s1: number,
): [number, number][] {
  const a = samplePath(line, cum, s0, false);
  const b = samplePath(line, cum, s1, false);
  const out: [number, number][] = [[a.x, a.z]];
  for (let i = 0; i < line.length; i++) {
    if (cum[i] > s0 + 1e-6 && cum[i] < s1 - 1e-6) out.push([line[i][0], line[i][1]]);
  }
  out.push([b.x, b.z]);
  const clean: [number, number][] = [];
  for (const p of out) {
    const last = clean[clean.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-7) clean.push(p);
  }
  return clean;
}

/** 横向安全区间搜索上限（m，与 STUDENT_AVOID.maxLateralM 同量级） */
const SAFE_LATERAL_MAX_M = 1.5;
const SAFE_LATERAL_STEP_M = 0.1;
/** 整条 link 安全区间采样步长（m，与穿楼严格判定 0.1 m 同口径） */
const LINK_SAFE_STEP_M = 0.1;

/** 点到建筑包围盒的距离（廉价剪枝，<= 到多边形轮廓距离） */
function bboxDistToBuilding(x: number, z: number, b: Building3d): number {
  const [minX, minZ, maxX, maxZ] = buildingBBox(b);
  const dx = x < minX ? minX - x : x > maxX ? x - maxX : 0;
  const dz = z < minZ ? minZ - z : z > maxZ ? z - maxZ : 0;
  return Math.hypot(dx, dz);
}

/** 横向点是否在建筑外且与墙体保持 margin 余量（bbox 先剪枝） */
function safeAtLateral(
  px: number,
  pz: number,
  nx: number,
  nz: number,
  a: number,
  solid: Building3d[],
  margin: number,
): boolean {
  const x = px + nx * a;
  const z = pz + nz * a;
  for (const b of solid) {
    if (margin > 0 && bboxDistToBuilding(x, z, b) >= margin) continue;
    if (pointInBuilding(x, z, b)) return false;
    if (margin > 0) {
      for (const ring of [b.footprint, ...(b.holes ?? [])]) {
        for (let i = 0; i < ring.length; i++) {
          const p0 = ring[i];
          const p1 = ring[(i + 1) % ring.length];
          if (distToSegment(x, z, p0[0], p0[1], p1[0], p1[1]) < margin) return false;
        }
      }
    }
  }
  return true;
}

/**
 * 任意路径点处沿法线方向的连续安全横向区间。
 * 优先留 0.15 m 建筑余量；若点本身已比 0.15 m 更贴墙，则退化为
 * 「该点实际余量」——硬保证仍然是不进入 footprint，不把合法端点判成不可用。
 */
function safeRangeAtPoint(
  p: { x: number; z: number; tx: number; tz: number },
  solid: Building3d[],
): [number, number] {
  const nx = -p.tz;
  const nz = p.tx;
  const clearance0 = clearanceToBuildings(p.x, p.z, solid);
  const margin = Math.min(0.15, Math.max(0, clearance0 - 1e-3));
  if (!safeAtLateral(p.x, p.z, nx, nz, 0, solid, margin)) return [0, 0];
  // 四周 1.5 m 内没有楼时直接返回满区间，避免逐点做多边形距离
  let far = true;
  for (const b of solid) {
    if (bboxDistToBuilding(p.x, p.z, b) <= SAFE_LATERAL_MAX_M + margin + 1e-6) {
      far = false;
      break;
    }
  }
  if (far) return [-SAFE_LATERAL_MAX_M, SAFE_LATERAL_MAX_M];
  let min = 0;
  let max = 0;
  for (let a = SAFE_LATERAL_STEP_M; a <= SAFE_LATERAL_MAX_M + 1e-4; a += SAFE_LATERAL_STEP_M) {
    if (!safeAtLateral(p.x, p.z, nx, nz, a, solid, margin)) break;
    max = a;
  }
  for (let a = -SAFE_LATERAL_STEP_M; a >= -SAFE_LATERAL_MAX_M - 1e-4; a -= SAFE_LATERAL_STEP_M) {
    if (!safeAtLateral(p.x, p.z, nx, nz, a, solid, margin)) break;
    min = a;
  }
  return [min, max];
}

/** 端点处沿法线方向的连续安全横向区间（保留旧函数名与口径） */
function safeAvoidRange(
  p: { x: number; z: number; tx: number; tz: number },
  solid: Building3d[],
): [number, number] {
  return safeRangeAtPoint(p, solid);
}

/** 整条 link 的 0.1 m 采样安全横向区间表（含全部折线顶点） */
function buildLinkSafeTable(
  line: [number, number][],
  cum: number[],
  total: number,
  solid: Building3d[],
): { safeS: number[]; safeMin: number[]; safeMax: number[] } {
  const samples: number[] = [];
  const pushS = (s: number) => {
    const u = Math.max(0, Math.min(total, s));
    const last = samples[samples.length - 1];
    if (last === undefined || u - last > 1e-4) samples.push(u);
  };
  const count = Math.max(1, Math.ceil(total / LINK_SAFE_STEP_M));
  for (let i = 0; i <= count; i++) pushS((i / count) * total);
  for (let i = 0; i < cum.length; i++) pushS(cum[i]);
  samples.sort((a, b) => a - b);
  const safeS: number[] = [];
  const safeMin: number[] = [];
  const safeMax: number[] = [];
  for (const s of samples) {
    const prev = safeS[safeS.length - 1];
    if (prev !== undefined && s - prev <= 1e-6) continue;
    const p = samplePath(line, cum, s, false);
    const range = safeRangeAtPoint(p, solid);
    safeS.push(s);
    safeMin.push(range[0]);
    safeMax.push(range[1]);
  }
  return { safeS, safeMin, safeMax };
}

/** 运行时按弧长取 link 安全横向区间（保守取相邻两采样点的交集） */
function linkSafeRange(link: WalkLink, s: number): [number, number] {
  const n = link.safeS.length;
  if (n === 0) return [-SAFE_LATERAL_MAX_M, SAFE_LATERAL_MAX_M];
  if (s <= link.safeS[0]) return [link.safeMin[0], link.safeMax[0]];
  if (s >= link.safeS[n - 1]) return [link.safeMin[n - 1], link.safeMax[n - 1]];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (link.safeS[mid] <= s) lo = mid;
    else hi = mid;
  }
  return [
    Math.max(link.safeMin[lo], link.safeMin[hi]),
    Math.min(link.safeMax[lo], link.safeMax[hi]),
  ];
}

/** 是否落在可走道路路面（半宽+0.15 m）或铺装面内 */
function onPavement(
  x: number,
  z: number,
  campus: CampusKey,
  roads: WalkRoad[],
  pavedAreas: PavedArea[],
): boolean {
  for (const r of roads) {
    if (distToPolyline(x, z, r.center) <= r.width / 2 + 0.15) return true;
  }
  for (const a of pavedAreas) {
    if (a.campus === campus && pointInRing(x, z, a.ring)) return true;
  }
  return false;
}

function connectorSafe(
  from: [number, number],
  to: [number, number],
  campus: CampusKey,
  solid: Building3d[],
  roads: WalkRoad[],
  pavedAreas: PavedArea[],
): boolean {
  const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (len > 1e-6 && polylineHitsBuildings([from, to], solid)) return false;
  const steps = Math.max(2, Math.ceil(len / 0.25));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = from[0] + (to[0] - from[0]) * t;
    const z = from[1] + (to[1] - from[1]) * t;
    for (const b of solid) {
      if (pointInBuilding(x, z, b)) return false;
    }
    if (!onPavement(x, z, campus, roads, pavedAreas)) return false;
  }
  return true;
}

/** 与 buildStudentPlan 的 walk 分支完全同一条路集合，避免两套筛选漂移 */
export function walkableRoads(
  campus: CampusKey,
  roads: RoadSeg[],
  buildings: Building3d[],
): WalkRoad[] {
  const solid = buildings.filter((b) => b.campus === campus && b.area_m2 >= 20);
  return roads
    .filter(
      (r) =>
        r.campus === campus &&
        !r.visualOnly &&
        !r.arterial &&
        (r.length ?? 0) >= 25 &&
        !polylineHitsBuildings(r.line, solid),
    )
    .map((r) => {
      const line = offsetPolyline(r.line, 1.2);
      const cum = cumulative(line);
      return {
        id: r.id,
        campus,
        center: r.line,
        line,
        cum,
        total: cum[cum.length - 1],
        len: r.length ?? 0,
        width: r.width ?? 3,
      };
    })
    .filter((r) => !polylineHitsBuildings(r.line, solid))
    .sort((a, b) => b.len - a.len);
}

function addNodeLink(map: Map<string, string[]>, key: string, linkId: string): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [linkId]);
  } else if (!list.includes(linkId)) {
    list.push(linkId);
  }
}

/**
 * 建行走 link 网络。
 *
 * 关键口径：所有 cut / roadStartS / roadEndS 都是 offset 1.2 m 人行道的累计弧长。
 * 中心线节点投影只用于求段号/段内 t，再按 offset 的段弧长映射，绝不用中心线 total。
 */
export function buildStudentWalkNetwork(input: {
  roads: RoadSeg[];
  buildings: Building3d[];
  graphs: Record<CampusKey, CampusGraph>;
  pavedAreas?: PavedArea[];
}): StudentWalkNetwork {
  const network: StudentWalkNetwork = {
    roads: new Map(),
    links: new Map(),
    roadLinks: new Map(),
    nodeLinks: new Map(),
    turns: [],
    unsafeTurns: new Set(),
  };
  const pavedAreas = input.pavedAreas ?? [];
  const campuses: CampusKey[] = ['north', 'south', 'east'];

  for (const campus of campuses) {
    const walkRoads = walkableRoads(campus, input.roads, input.buildings);
    const solid = input.buildings.filter((b) => b.campus === campus && b.area_m2 >= 20);
    const graphNodes = input.graphs[campus]?.nodes ?? [];

    for (const wr of walkRoads) {
      network.roads.set(`${campus}:${wr.id}`, wr);
      const rawCuts: { s: number; keys: string[] }[] = [
        { s: 0, keys: [endpointKeyOf(campus, wr.id, 0)] },
        { s: wr.total, keys: [endpointKeyOf(campus, wr.id, 1)] },
      ];

      // 端点 1 m 内有 graph 节点就改用节点 key
      for (const end of [0, 1] as const) {
        const p = wr.center[end === 0 ? 0 : wr.center.length - 1];
        let best: { d: number; id: string } | null = null;
        for (const n of graphNodes) {
          const d = Math.hypot(n.x - p[0], n.z - p[1]);
          if (d <= 1.0 && (!best || d < best.d)) best = { d, id: n.id };
        }
        if (best) rawCuts[end].keys = [nodeKeyOf(campus, best.id)];
      }

      // 中心线上的 graph 节点（包括中段 T/十字）
      for (const n of graphNodes) {
        const hit = nearestOnPolyline(n.x, n.z, wr.center);
        if (hit.dist <= 0.75) {
          const s = wr.cum[hit.seg] + hit.t * (wr.cum[hit.seg + 1] - wr.cum[hit.seg]);
          rawCuts.push({ s, keys: [nodeKeyOf(campus, n.id)] });
        }
      }

      rawCuts.sort((a, b) => a.s - b.s);
      const clusters: { s: number; keys: Set<string> }[] = [];
      for (const cut of rawCuts) {
        const last = clusters[clusters.length - 1];
        if (!last || cut.s - last.s >= MIN_CUT_GAP_M) {
          clusters.push({ s: cut.s, keys: new Set(cut.keys) });
        } else {
          for (const k of cut.keys) last.keys.add(k);
        }
      }
      // 端点必须精确落在 0 / offset total
      clusters[0].s = 0;
      clusters[clusters.length - 1].s = wr.total;

      const links: WalkLink[] = [];
      for (let i = 0; i + 1 < clusters.length; i++) {
        const a = clusters[i];
        const b = clusters[i + 1];
        const len = b.s - a.s;
        if (len < MIN_LINK_M) continue;
        const line = slicePolyline(wr.line, wr.cum, a.s, b.s);
        const cum = cumulative(line);
        const total = cum[cum.length - 1];
        if (total <= 1e-6) continue;
        const sp = samplePath(line, cum, 0, false);
        const ep = samplePath(line, cum, total, false);
        const startAliases = [...a.keys].sort();
        const endAliases = [...b.keys].sort();
        const safeTable = buildLinkSafeTable(line, cum, total, solid);
        const link: WalkLink = {
          id: `${campus}:${wr.id}:${i}`,
          roadId: wr.id,
          campus,
          line,
          cum,
          total,
          roadStartS: a.s,
          roadEndS: b.s,
          startNode: startAliases[0],
          endNode: endAliases[0],
          startAliases,
          endAliases,
          safeAvoidStart: safeAvoidRange(sp, solid),
          safeAvoidEnd: safeAvoidRange(ep, solid),
          safeS: safeTable.safeS,
          safeMin: safeTable.safeMin,
          safeMax: safeTable.safeMax,
        };
        links.push(link);
        network.links.set(link.id, link);
        for (const key of startAliases) addNodeLink(network.nodeLinks, key, link.id);
        for (const key of endAliases) addNodeLink(network.nodeLinks, key, link.id);
      }
      network.roadLinks.set(`${campus}:${wr.id}`, links);
    }

    // 不同道路的有向路口对：同路直行不需要连接段，不纳入 turns
    const seen = new Set<string>();
    for (const [key, ids] of network.nodeLinks) {
      if (!key.startsWith(`node:${campus}:`)) continue;
      const uniq = [...new Set(ids)];
      for (const fromId of uniq) {
        for (const toId of uniq) {
          if (fromId === toId) continue;
          const fromLink = network.links.get(fromId);
          const toLink = network.links.get(toId);
          if (!fromLink || !toLink || fromLink.roadId === toLink.roadId) continue;
          const pair = `${fromId}>${toId}`;
          if (seen.has(pair)) continue;
          seen.add(pair);
          const fromAtStart = fromLink.startAliases.includes(key);
          const fromAtEnd = fromLink.endAliases.includes(key);
          const toAtStart = toLink.startAliases.includes(key);
          const toAtEnd = toLink.endAliases.includes(key);
          if ((!fromAtStart && !fromAtEnd) || (!toAtStart && !toAtEnd)) continue;
          const from: [number, number] = fromAtStart
            ? [fromLink.line[0][0], fromLink.line[0][1]]
            : [fromLink.line[fromLink.line.length - 1][0], fromLink.line[fromLink.line.length - 1][1]];
          const to: [number, number] = toAtStart
            ? [toLink.line[0][0], toLink.line[0][1]]
            : [toLink.line[toLink.line.length - 1][0], toLink.line[toLink.line.length - 1][1]];
          const safe = connectorSafe(from, to, campus, solid, walkRoads, pavedAreas);
          network.turns.push({ fromLinkId: fromId, toLinkId: toId, from, to, safe });
          if (!safe) network.unsafeTurns.add(pair);
        }
      }
    }
  }

  return network;
}

/** 把某条道路的 offset s 映射到包含它的 link；dir=-1 时选切点前的 link */
export function linkAt(
  network: StudentWalkNetwork,
  campus: CampusKey,
  roadId: string,
  s: number,
  dir: 1 | -1,
): { link: WalkLink; localS: number; dir: 1 | -1 } | null {
  const links = network.roadLinks.get(`${campus}:${roadId}`);
  if (!links || links.length === 0) return null;
  const total = links[links.length - 1].roadEndS;
  const u = clamp(s, 0, total);
  if (dir === 1) {
    for (const link of links) {
      if (u >= link.roadStartS - 1e-9 && u < link.roadEndS - 1e-9) {
        return { link, localS: u - link.roadStartS, dir };
      }
    }
    const last = links[links.length - 1];
    return { link: last, localS: last.total, dir };
  }
  for (const link of links) {
    if (u > link.roadStartS + 1e-9 && u <= link.roadEndS + 1e-9) {
      return { link, localS: link.roadEndS - u, dir };
    }
  }
  const first = links[0];
  if (u <= first.roadStartS + 1e-9) {
    return { link: first, localS: first.total, dir };
  }
  const last = links[links.length - 1];
  return { link: last, localS: 0, dir };
}

/** 从指定节点进入 link 时的取向：start 正向、end 反向 */
export function orientLink(
  link: WalkLink,
  nodeKey: string,
): { line: [number, number][]; cum: number[]; total: number; roadEnd: 0 | 1 } {
  const atStart = link.startAliases.includes(nodeKey);
  const atEnd = link.endAliases.includes(nodeKey);
  if (atEnd && !atStart) {
    const line = reversePolyline(link.line);
    return { line, cum: cumulative(line), total: link.total, roadEnd: 0 };
  }
  return { line: link.line, cum: link.cum, total: link.total, roadEnd: 1 };
}

/** 目标 link 在指定节点处的入口坐标 */
export function linkEntryPoint(link: WalkLink, nodeKey: string): [number, number] {
  if (link.startAliases.includes(nodeKey)) {
    return [link.line[0][0], link.line[0][1]];
  }
  return [link.line[link.line.length - 1][0], link.line[link.line.length - 1][1]];
}

/* ───────────── 生成 ───────────── */

export interface StudentPlanInput {
  density: StudentDensity;
  buildings: Building3d[];
  roads: RoadSeg[];
  venues: Venue3d[];
  seed?: number;
}

function pickModel(mode: StudentMode, gender: 'f' | 'm', rng: () => number): StudentModelId {
  const pool: StudentModelId[] =
    mode === 'run'
      ? gender === 'f'
        ? ['girl-sport']
        : ['boy-sport']
      : gender === 'f'
        ? ['girl-blonde', 'girl-beret']
        : ['boy-plain', 'boy-backpack'];
  return pool[Math.floor(rng() * pool.length) % pool.length];
}

/**
 * 生成一批学生。
 * 规则：每台学生的性别按 id 奇偶交替 → 总体男女 1:1（运动服学生同样一比一）。
 */
export function buildStudentPlan(input: StudentPlanInput): StudentSpec[] {
  const { density, buildings, roads, venues } = input;
  const rng = mulberry32(input.seed ?? 20261113);
  const specs: StudentSpec[] = [];
  let nextId = 0;

  const campuses: CampusKey[] = ['north', 'south', 'east'];
  for (const campus of campuses) {
    const quota = STUDENT_QUOTA[density][campus];
    if (quota <= 0) continue;

    const campusBuildings = buildings.filter((b) => b.campus === campus);
    const solid = campusBuildings.filter((b) => b.area_m2 >= 20);
    const teaching = solid.filter((b) => b.building_type === 'teaching');

    // 北校「outermost」场地有几十个（含看台、沙坑等小场地），按面积取最大的那个才是红旗操场
    const track =
      campus === 'north'
        ? venues
            .filter(
              (v) =>
                v.campus === 'north' &&
                v.type === 'sport' &&
                v.sport === 'outermost' &&
                v.area_m2 > 3000,
            )
            .sort((a, b) => b.area_m2 - a.area_m2)[0]
        : undefined;

    const runCount = track ? Math.round(quota * STUDENT_RATIO.run) : 0;
    const standCount = Math.round(quota * STUDENT_RATIO.stand);
    const walkCount = Math.max(0, quota - runCount - standCount);

    // ---- 奔跑：操场逆时针 ----
    if (runCount > 0 && track) {
      const loop = stadiumLoop(track.footprint, 6);
      const cum = cumulative(loop);
      const total = cum[cum.length - 1];
      for (let i = 0; i < runCount; i++) {
        const gender = nextId % 2 === 0 ? 'f' : 'm';
        const s0 = ((i + 0.5) / runCount) * total + (rng() - 0.5) * 6;
        const p = samplePath(loop, cum, s0, true);
        const speed =
          STUDENT_SPEED.runMin + rng() * (STUDENT_SPEED.runMax - STUDENT_SPEED.runMin);
        specs.push({
          id: nextId,
          campus,
          mode: 'run',
          model: pickModel('run', gender, rng),
          path: loop,
          closed: true,
          s0,
          speed,
          x: p.x,
          z: p.z,
          yaw: Math.atan2(p.tx, p.tz),
          dir: 1,
          phase: rng(),
        });
        nextId++;
      }
    }

    // ---- 站立：教学楼外围 ----
    const standSpots: [number, number][] = [];
    const anchorBuildings = teaching.length > 0 ? teaching : solid.slice(0, 6);
    for (let i = 0; i < standCount; i++) {
      let placed: [number, number] | null = null;
      for (let attempt = 0; attempt < 24 && !placed; attempt++) {
        const b = anchorBuildings[Math.floor(rng() * anchorBuildings.length) % anchorBuildings.length];
        if (!b || b.footprint.length < 3) break;
        const edge = Math.floor(rng() * b.footprint.length) % b.footprint.length;
        const next = (edge + 1) % b.footprint.length;
        const t = rng();
        const px = b.footprint[edge][0] + (b.footprint[next][0] - b.footprint[edge][0]) * t;
        const pz = b.footprint[edge][1] + (b.footprint[next][1] - b.footprint[edge][1]) * t;
        // 从楼心向外推开 2.6~4.6 m，保证站在楼外
        let dx = px - b.centroid[0];
        let dz = pz - b.centroid[1];
        const dl = Math.hypot(dx, dz) || 1;
        dx /= dl;
        dz /= dl;
        const off = 2.6 + rng() * 2.0;
        const x = px + dx * off;
        const z = pz + dz * off;
        if (clearanceToBuildings(x, z, solid) < 1.2) continue;
        if (standSpots.some((p) => Math.hypot(p[0] - x, p[1] - z) < 1.6)) continue;
        placed = [x, z];
      }
      if (!placed) continue;
      standSpots.push(placed);
      const gender = nextId % 2 === 0 ? 'f' : 'm';
      specs.push({
        id: nextId,
        campus,
        mode: 'stand',
        model: pickModel('stand', gender, rng),
        path: [],
        closed: false,
        s0: 0,
        speed: 0,
        x: placed[0],
        z: placed[1],
        yaw: rng() * Math.PI * 2,
        dir: 1,
        phase: rng(),
      });
      nextId++;
    }

    // ---- 行走：道路上，走右侧 1.2 m ----
    if (walkCount > 0) {
      const walkRoads = walkableRoads(campus, roads, buildings);
      for (let i = 0; i < walkCount && walkRoads.length > 0; i++) {
        const road = walkRoads[i % walkRoads.length];
        const s0 = rng() * road.total;
        const p = samplePath(road.line, road.cum, s0, false);
        const gender = nextId % 2 === 0 ? 'f' : 'm';
        const dir: 1 | -1 = rng() < 0.5 ? 1 : -1;
        const speed =
          STUDENT_SPEED.walkMin + rng() * (STUDENT_SPEED.walkMax - STUDENT_SPEED.walkMin);
        specs.push({
          id: nextId,
          campus,
          mode: 'walk',
          model: pickModel('walk', gender, rng),
          path: road.line,
          closed: false,
          s0,
          speed,
          x: p.x,
          z: p.z,
          yaw: Math.atan2(p.tx * dir, p.tz * dir),
          dir,
          roadId: road.id,
          roadEnd: dir === 1 ? 1 : 0,
          phase: rng(),
        });
        nextId++;
      }
    }
  }

  return specs;
}

/** 各密度下的总人数（面板显示与测试共用） */
export function studentCountOf(density: StudentDensity): number {
  const q = STUDENT_QUOTA[density];
  return q.north + q.south + q.east;
}

/* ───────────── 运行时推进 ───────────── */

export function createStudentStates(
  specs: StudentSpec[],
  network?: StudentWalkNetwork,
): StudentState[] {
  return specs.map((spec) => {
    let path = spec.path;
    let cum = spec.path.length >= 2 ? cumulative(spec.path) : [0];
    let total = cum[cum.length - 1] || 0;
    let s = spec.s0;
    let dir = spec.dir;
    let linkId: string | undefined;
    let linkForward: 0 | 1 = 0;
    let roadEnd: 0 | 1 = spec.roadEnd ?? (spec.dir === 1 ? 1 : 0);

    if (network && spec.mode === 'walk' && spec.roadId && total > 0) {
      const loc = linkAt(network, spec.campus, spec.roadId, spec.s0, spec.dir);
      if (loc) {
        path = loc.dir === 1 ? loc.link.line : reversePolyline(loc.link.line);
        cum = loc.dir === 1 ? loc.link.cum : cumulative(path);
        total = loc.link.total;
        s = loc.localS;
        dir = 1;
        linkId = loc.link.id;
        linkForward = loc.dir === 1 ? 1 : 0;
        roadEnd = loc.dir === 1 ? 1 : 0;
      }
    }

    return {
      ...spec,
      path,
      cum,
      total,
      s,
      dir,
      roadId: spec.roadId,
      roadEnd,
      linkId,
      linkForward,
      linkConnectorM: 0,
      switchCount: 0,
      switchCooldownS: 0,
      prevLinkId: undefined,
      cx: spec.x,
      cz: spec.z,
      cyaw: spec.yaw,
      avoid: 0,
      lane: 0,
      social: 0,
      avoidSide: 1,
      baseX: spec.x,
      baseZ: spec.z,
      ox: 0,
      oz: 0,
      turnS: 0,
      idleT: spec.phase * 10,
      curSpeed: spec.speed,
      stillS: 0,
      yieldS: 0,
      patientS: 0,
      throughStart: false,
      boxNode: null,
      boxFrom: null,
      holdS: 0,
      boxStartNode: null,
      boxStartFrom: null,
    };
  });
}

export interface DogPoint {
  x: number;
  z: number;
}

function nearestDog(
  x: number,
  z: number,
  dogs: DogPoint[],
  radius: number,
): { dx: number; dz: number; dist: number } | null {
  let best: { dx: number; dz: number; dist: number } | null = null;
  for (const d of dogs) {
    const dx = x - d.x;
    const dz = z - d.z;
    const dist = Math.hypot(dx, dz);
    if (dist < radius && (!best || dist < best.dist)) best = { dx, dz, dist };
  }
  return best;
}

/** link 某一端对应的全部节点别名（重复节点/cut 聚类后不能只看 canonical） */
export function linkExitNodeKeys(link: WalkLink, forward: 0 | 1, atStart: boolean): string[] {
  if (atStart) return forward === 1 ? link.startAliases : link.endAliases;
  return forward === 1 ? link.endAliases : link.startAliases;
}

/** 当前 link 在行进方向上的出口节点别名 */
function linkExitNodes(st: StudentState, link: WalkLink): string[] {
  if (st.dir === 1) {
    return st.linkForward === 1 ? link.endAliases : link.startAliases;
  }
  return st.linkForward === 1 ? link.startAliases : link.endAliases;
}

/** 当前 link 在行进方向上的端点 safeAvoid 区间 */
function linkExitSafe(st: StudentState, link: WalkLink): [number, number] {
  if (st.dir === 1) return st.linkForward === 1 ? link.safeAvoidEnd : link.safeAvoidStart;
  return st.linkForward === 1 ? link.safeAvoidStart : link.safeAvoidEnd;
}

interface ExitChoice {
  link: WalkLink;
  entryKey: string;
  sameRoad: boolean;
}

/** 纯函数：按与 handleLinkEnd 完全相同的规则选出下一个 link；无可用则 null */
function chooseExitLink(
  st: StudentState,
  network: StudentWalkNetwork,
  current: WalkLink,
  nodeKeys: string[],
): ExitChoice | null {
  const ids: string[] = [];
  for (const key of nodeKeys) {
    for (const id of network.nodeLinks.get(key) ?? []) {
      if (id !== current.id && !ids.includes(id)) ids.push(id);
    }
  }
  let pool = ids;
  if (pool.length > 1 && st.prevLinkId) {
    const withoutPrev = pool.filter((id) => id !== st.prevLinkId);
    if (withoutPrev.length > 0) pool = withoutPrev;
  }
  pool = pool.filter((id) => {
    const target = network.links.get(id);
    if (!target) return false;
    if (target.roadId === st.roadId) return true;
    return !network.unsafeTurns.has(`${current.id}>${id}`);
  });
  if (pool.length === 0) return null;

  const info = pool.map((id) => {
    const link = network.links.get(id)!;
    const startKey = nodeKeys.find((key) => link.startAliases.includes(key));
    const endKey = nodeKeys.find((key) => link.endAliases.includes(key));
    const entryKey = startKey ?? endKey;
    // 只有同一条路、且是行进方向上的下一段，才算「直行」；避免把掉头当直行
    const sameRoad =
      link.roadId === st.roadId &&
      link.id !== st.prevLinkId &&
      st.dir === 1 &&
      (st.linkForward === 1
        ? link.roadStartS >= current.roadEndS - 1e-6
        : link.roadEndS <= current.roadStartS + 1e-6);
    return { link, entryKey, sameRoad };
  });
  const usable = info.filter((c) => c.entryKey !== undefined);
  if (usable.length === 0) return null;

  let candidates = usable;
  if (st.switchCooldownS > 0) {
    const straight = candidates.filter((c) => c.sameRoad);
    if (straight.length > 0) candidates = straight;
  }
  if (!candidates.some((c) => c.sameRoad)) {
    const long = candidates.filter((c) => c.link.total >= MIN_TURN_TAIL_M);
    if (long.length > 0) candidates = long;
  }
  candidates.sort((a, b) => a.link.id.localeCompare(b.link.id));

  const hashKeys = [...nodeKeys].sort((a, b) => a.localeCompare(b)).join(',');
  return (
    candidates[
      fnv1a32(`${st.id}|${st.switchCount}|${current.id}|${hashKeys}|${candidates.length}`) %
        candidates.length
    ] as ExitChoice
  );
}

/** 到 link 端点后：同路直行/转向/回退 */
function handleLinkEnd(st: StudentState, network: StudentWalkNetwork, nodeKeys: string[]): void {
  const current = st.linkId ? network.links.get(st.linkId) : undefined;
  if (!current) return;

  const chosen = chooseExitLink(st, network, current, nodeKeys);
  if (!chosen) {
    st.dir = st.dir === 1 ? -1 : 1;
    st.roadEnd = st.roadEnd === 1 ? 0 : 1;
    st.turnS = 0.45;
    st.prevLinkId = undefined;
    st.throughStart = false;
    st.boxStartNode = null;
    st.boxStartFrom = null;
    return;
  }

  const entryKey = chosen.entryKey;
  const oriented = orientLink(chosen.link, entryKey);
  const oldDir = st.dir;
  const oldEndS = oldDir === 1 ? st.total : 0;
  const fromP = samplePath(st.path, st.cum, oldEndS, false);
  const toP = linkEntryPoint(chosen.link, entryKey);

  // 同路直行切点：横向偏移在新旧 link 上法线一致、位置连续，保留车道偏移不收回 0，
  // 避免对向/同路车流在切点处全部收拢到中心线互相堵死；真正转向/掉头端点仍按 laneFadeM 收回。
  let straightAlign = false;
  const fwdX = fromP.tx * oldDir;
  const fwdZ = fromP.tz * oldDir;
  if (chosen.sameRoad && oriented.line.length >= 2) {
    let dx = oriented.line[1][0] - oriented.line[0][0];
    let dz = oriented.line[1][1] - oriented.line[0][1];
    const dl = Math.hypot(dx, dz) || 1;
    dx /= dl;
    dz /= dl;
    straightAlign = fwdX * dx + fwdZ * dz > 0.85;
  }
  st.throughStart = straightAlign;

  // 转向时新 path 从「当前带横向偏移的实际位置」起步（而不是强制跳到中心线端点），
  // 避免在路口中心与另一来向停止线/等待者重叠而 candidateSafe 永久拒绝；直行切点仍从中心线起步以保持横向连续。
  let startX = fromP.x;
  let startZ = fromP.z;
  if (!straightAlign) {
    const oldNrm = smoothLeftNormal(st.path, st.cum, oldEndS, st.closed);
    const oldLat = st.lane + st.avoid;
    startX += oldNrm.nx * oldLat;
    startZ += oldNrm.nz * oldLat;
  }
  const line: [number, number][] = [[startX, startZ]];
  const push = (p: [number, number]) => {
    const last = line[line.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-7) line.push(p);
  };
  push(toP);
  for (const p of oriented.line) push(p);
  const cum = cumulative(line);
  const total = cum[cum.length - 1] || 0;
  if (total <= 1e-6) {
    st.dir = st.dir === 1 ? -1 : 1;
    st.turnS = 0.45;
    st.throughStart = false;
    st.boxStartNode = null;
    st.boxStartFrom = null;
    return;
  }

  // 路口盒：刚换路后仍在「刚离开的 node」盒内，来向=换路前 link（直到走出 connector+盒深）
  const leftNodeKey = linkExitNodeKeyOf(st, current);
  st.boxStartNode = leftNodeKey;
  st.boxStartFrom = current.id;
  st.boxNode = leftNodeKey;
  st.boxFrom = current.id;

  st.path = line;
  st.cum = cum;
  st.total = total;
  st.s = 0;
  st.dir = 1;
  st.linkId = chosen.link.id;
  st.linkForward = oriented.roadEnd;
  st.linkConnectorM = Math.hypot(toP[0] - fromP.x, toP[1] - fromP.z);
  st.roadId = chosen.link.roadId;
  st.roadEnd = oriented.roadEnd;
  st.prevLinkId = current.id;
  st.avoid = 0;
  if (chosen.sameRoad) {
    st.turnS = 0;
  } else {
    st.turnS = 0.45;
    st.switchCooldownS = 1.5;
    st.switchCount++;
  }
}

/** 把当前 path 弧长映射到 link 规范坐标，并返回当前路径朝向下的安全横向区间 */
function linkSafeRangeForState(st: StudentState, link: WalkLink): [number, number] {
  const localS = clamp(st.s - st.linkConnectorM, 0, link.total);
  const canonicalS = st.linkForward === 1 ? localS : link.total - localS;
  const canonical = linkSafeRange(link, canonicalS);
  if (st.linkForward === 1) return canonical;
  return [-canonical[1], -canonical[0]];
}

/** 当前 link 沿行进方向将要到达的出口 node key */
function linkExitNodeKeyOf(st: StudentState, link: WalkLink): string {
  if (st.dir === 1) return st.linkForward === 1 ? link.endNode : link.startNode;
  return st.linkForward === 1 ? link.startNode : link.endNode;
}

/**
 * 当前 link 出口是否为「同路直行切点」（下一段仍是同一条路且方向基本一致）。
 * 仅用于决定端点处车道偏移是否需要收回 0：直行切点横向连续，不收回，避免对向车流在切点收拢死锁。
 */
function exitIsStraightThrough(st: StudentState, network: StudentWalkNetwork, link: WalkLink): boolean {
  if (st.mode !== 'walk' || st.closed || st.dir !== 1 || !st.linkId || st.total <= 0) return false;
  const chosen = chooseExitLink(st, network, link, linkExitNodes(st, link));
  if (!chosen || !chosen.sameRoad) return false;
  const oriented = orientLink(chosen.link, chosen.entryKey);
  if (oriented.line.length < 2) return false;
  const p = samplePath(st.path, st.cum, st.total, false);
  let dx = oriented.line[1][0] - oriented.line[0][0];
  let dz = oriented.line[1][1] - oriented.line[0][1];
  const dl = Math.hypot(dx, dz) || 1;
  dx /= dl;
  dz /= dl;
  return p.tx * dx + p.tz * dz > 0.85;
}

function positiveMod(v: number, m: number): number {
  return ((v % m) + m) % m;
}

/**
 * 折线顶点附近平滑过渡的左法线（未归一化，尖角处长度自然缩小，横向偏移连续）。
 * 路径线段内与 samplePath 的 (-tz, tx) 一致；距顶点 cornerBlendM 内与相邻段混合。
 */
function smoothLeftNormal(
  path: [number, number][],
  cum: number[],
  s: number,
  closed: boolean,
): { nx: number; nz: number } {
  const n = path.length;
  const total = cum[n - 1];
  let u = s;
  if (closed) u = ((u % total) + total) % total;
  else u = Math.max(0, Math.min(total, u));
  let i = 0;
  while (i < n - 2 && cum[i + 1] <= u) i++;
  const segNormal = (idx: number): [number, number] => {
    const dx = path[idx + 1][0] - path[idx][0];
    const dz = path[idx + 1][1] - path[idx][1];
    const l = Math.hypot(dx, dz) || 1;
    return [-dz / l, dx / l];
  };
  let [nx, nz] = segNormal(i);
  const blend = STUDENT_SOCIAL.cornerBlendM;
  const prevIdx = i > 0 ? i - 1 : closed && n >= 3 ? n - 2 : -1;
  const nextIdx = i + 1 < n - 1 ? i + 1 : closed && n >= 3 ? 0 : -1;
  if (prevIdx >= 0) {
    const d = u - cum[i];
    if (d < blend) {
      const w = smoothstep01(0.5 * (1 - d / blend));
      const [px, pz] = segNormal(prevIdx);
      nx = nx * (1 - w) + px * w;
      nz = nz * (1 - w) + pz * w;
    }
  }
  if (nextIdx >= 0) {
    const d = cum[i + 1] - u;
    if (d < blend) {
      const w = smoothstep01(0.5 * (1 - d / blend));
      const [qx, qz] = segNormal(nextIdx);
      nx = nx * (1 - w) + qx * w;
      nz = nz * (1 - w) + qz * w;
    }
  }
  return { nx, nz };
}

/**
 * 推进一帧。
 *
 * 位置规则：
 * - 行走：有 network 时沿 link 人行道弧长前进，到端点按 nodeLinks 直行/换路；
 *   没有 network 时保持旧逻辑（到端点掉头）；在行进方向右侧保持 ≤ laneM 的横向偏移，
 *   端点 laneFadeM 内平滑收回 0；
 * - 奔跑：始终闭环，不受换路影响，不加常驻车道偏移；
 * - 站立：原地轻微摆动，狗靠近时挪开；
 * - 机器狗避让：只做横向让位（沿路径法线），avoid 字段语义不变；
 * - 学生间轻量避碰：同向跟驰（lookAheadM/minGapM）、对向/交叉按学号让行（yieldDistM）、
 *   站立避让（前向 1.2 m / 横向 0.7 m）；大 dt 内部拆成 ≤ maxSubstepM 的子步防穿透。
 */
export function advanceStudents(
  states: StudentState[],
  dt: number,
  dogs: DogPoint[],
  network?: StudentWalkNetwork,
): void {
  if (dt <= 0) {
    for (const st of states) {
      if (st.mode !== 'stand') continue;
      st.cx = st.baseX;
      st.cz = st.baseZ;
    }
    return;
  }
  const A = STUDENT_AVOID;
  const SOCIAL = STUDENT_SOCIAL;
  const nStates = states.length;
  if (nStates === 0) return;

  for (const st of states) {
    if (!Number.isFinite(st.lane)) st.lane = 0;
    if (!Number.isFinite(st.social)) st.social = 0;
    if (!Number.isFinite(st.linkConnectorM)) st.linkConnectorM = 0;
  }

  // 站立者一帧更新一次（原逻辑：原地摆动 + 狗靠近挪开）
  const kStand = 1 - Math.exp(-dt / A.smoothS);
  for (const st of states) {
    if (st.mode !== 'stand') continue;
    st.idleT += dt;
    let tx = 0;
    let tz = 0;
    const near = nearestDog(st.baseX, st.baseZ, dogs, 2.4);
    if (near && near.dist > 1e-4) {
      const push = (1 - near.dist / 2.4) * A.standShiftM;
      tx = (near.dx / near.dist) * push;
      tz = (near.dz / near.dist) * push;
    }
    st.ox += (tx - st.ox) * kStand;
    st.oz += (tz - st.oz) * kStand;
    st.cx = st.baseX + st.ox;
    st.cz = st.baseZ + st.oz;
    // 站立者轻微换重心：绕自身竖轴摆 ±3°，周期约 20 s
    st.cyaw = st.yaw + Math.sin(st.idleT * 0.31) * 0.05;
  }

  // 一帧只做一次的计时/转身递减，子步内不再重复扣减（保持旧帧语义）
  const blockedRest = new Uint8Array(nStates);
  // 本帧内已经换路/掉头者：余下子步不再推进（与旧整帧语义一致）
  const doneRest = new Uint8Array(nStates);
  let maxSpeed = 0;
  for (let i = 0; i < nStates; i++) {
    const st = states[i];
    if (st.mode === 'stand' || st.path.length < 2) continue;
    if (st.turnS > 0) st.turnS = Math.max(0, st.turnS - dt);
    if (st.turnS > 0) blockedRest[i] = 1;
    const linkMode = !!(network && st.mode === 'walk' && !st.closed && st.linkId && st.total > 0);
    if (linkMode) st.switchCooldownS = Math.max(0, st.switchCooldownS - dt);
    if (st.speed > maxSpeed) maxSpeed = st.speed;
  }

  const nSub = Math.max(
    1,
    Math.min(64, Math.ceil((maxSpeed * dt) / SOCIAL.maxSubstepM)),
  );
  const dtSub = dt / nSub;
  const kAvoid = 1 - Math.exp(-dtSub / A.smoothS);
  const kSocial = 1 - Math.exp(-dtSub / SOCIAL.lateralSmoothS);

  // 复用缓冲区（每子步重置），避免 192 人 × 多子步时反复分配
  const snapX = new Float64Array(nStates);
  const snapZ = new Float64Array(nStates);
  const snapFx = new Float64Array(nStates);
  const snapFz = new Float64Array(nStates);
  /** 本子步沿路径实际前进距离（m），用于 curSpeed / stillS */
  const moved = new Float64Array(nStates);
  const moving = new Uint8Array(nStates);
  const movable = new Uint8Array(nStates);
  const cap = new Float64Array(nStates);
  const yieldStop = new Uint8Array(nStates);
  const steerHas = new Uint8Array(nStates);
  const steerBase = new Float64Array(nStates);
  const steerScore = new Float64Array(nStates);
  const steerOtherId = new Float64Array(nStates);
  // 路口盒通行权（T3）缓冲区
  const boxBlocked = new Uint8Array(nStates);
  const boxLinkMode = new Uint8Array(nStates);
  const boxExitNode: (string | null)[] = [];
  const boxRem = new Float64Array(nStates);
  const boxMembers = new Map<string, { idx: number; from: string }[]>();
  // 同路直行切点判定缓存：避免每一子步重复 chooseExitLink（输入变化时自动失效）
  const exitCacheLink: (string | undefined)[] = [];
  const exitCachePrev: (string | undefined)[] = [];
  const exitCacheSw = new Int32Array(nStates);
  const exitCacheCool = new Uint8Array(nStates);
  const exitCacheFwd = new Uint8Array(nStates);
  const exitCacheDir = new Int8Array(nStates);
  const exitCacheVal = new Uint8Array(nStates);
  const cachedExitStraight = (idx: number, link: WalkLink): boolean => {
    if (!network) return false;
    const st = states[idx];
    const cool = st.switchCooldownS > 0 ? 1 : 0;
    if (
      exitCacheVal[idx] !== 0 &&
      exitCacheLink[idx] === st.linkId &&
      exitCachePrev[idx] === st.prevLinkId &&
      exitCacheSw[idx] === st.switchCount &&
      exitCacheCool[idx] === cool &&
      exitCacheFwd[idx] === st.linkForward &&
      exitCacheDir[idx] === st.dir
    ) {
      return exitCacheVal[idx] === 2;
    }
    const val = exitIsStraightThrough(st, network, link);
    exitCacheLink[idx] = st.linkId;
    exitCachePrev[idx] = st.prevLinkId;
    exitCacheSw[idx] = st.switchCount;
    exitCacheCool[idx] = cool;
    exitCacheFwd[idx] = st.linkForward;
    exitCacheDir[idx] = st.dir;
    exitCacheVal[idx] = val ? 2 : 1;
    return val;
  };
  const grid = new Map<string, number[]>();
  const gridX = new Int32Array(nStates);
  const gridZ = new Int32Array(nStates);
  // 近邻网格按世界坐标统一（不再按校区隔离）：R208(北)/R369(南) 等跨校区共用道路上也能互相看见
  const cellKey = (cx: number, cz: number): string => `${cx}:${cz}`;
  const cell = SOCIAL.gridCellM;
  const laneM = SOCIAL.laneM;
  const pairGap = SOCIAL.minGapM + 0.005;
  const followLat = SOCIAL.followLateralM;
  const sameDot = SOCIAL.followSameDirDot;
  const lookAhead = SOCIAL.lookAheadM;
  const yieldDist = SOCIAL.yieldDistM;
  const horizon = SOCIAL.yieldHorizonS;
  const hardGap = SOCIAL.hardClearanceM + 0.005;
  const stillEps = SOCIAL.stillSpeedEps;
  const sidestepLook = SOCIAL.sidestepLookM;
  const sidestepLat = SOCIAL.sidestepLateralM;
  const sidestepGap = pairGap + SOCIAL.sidestepMarginM;
  const holdDist = SOCIAL.holdDistM;
  const yieldMax = SOCIAL.yieldMaxS;
  const behindAlong = SOCIAL.behindAlongM;
  const patienceS = SOCIAL.patienceS;
  const patienceHoldS = SOCIAL.patienceHoldS;
  const sidestepMax = SOCIAL.sidestepM;
  const jBoxM = SOCIAL.junctionBoxM;
  const boxMaxWaitS = SOCIAL.boxMaxWaitS;
  const exitClearM = SOCIAL.exitClearM;
  const exitClearRadius = SOCIAL.exitClearRadiusM;

  for (let sub = 0; sub < nSub; sub++) {
    // 1) 快照当前位置与行进方向
    for (let i = 0; i < nStates; i++) {
      const st = states[i];
      snapX[i] = st.cx;
      snapZ[i] = st.cz;
      moved[i] = 0;
      moving[i] = 0;
      snapFx[i] = 0;
      snapFz[i] = 0;
      cap[i] = Infinity;
      yieldStop[i] = 0;
      steerHas[i] = 0;
      steerBase[i] = 0;
      steerScore[i] = Infinity;
      steerOtherId[i] = Infinity;
      if (st.mode !== 'stand' && st.path.length >= 2) {
        const p = samplePath(st.path, st.cum, st.s, st.closed);
        moving[i] = 1;
        snapFx[i] = p.tx * st.dir;
        snapFz[i] = p.tz * st.dir;
      }
      movable[i] = moving[i] && !blockedRest[i] && !doneRest[i] && st.speed > 0 ? 1 : 0;
    }

    /** 静止障碍：站立者，或移动者已连续静止 ≥ stillHalfS（让行停住/被挡/排队都算） */
    const isStillPerson = (idx: number): boolean => {
      const s = states[idx];
      return s.mode === 'stand' || s.stillS >= SOCIAL.stillHalfS - 1e-9;
    };
    /** 当前确实在移动（上一步实际速度 ≥ eps 且本步可动） */
    const isActuallyMoving = (idx: number): boolean =>
      movable[idx] === 1 && states[idx].curSpeed >= stillEps - 1e-9;
    /** 正在动，或正在让行等待（用意图速度继续判断冲突，避免停下后让行语义丢失） */
    const isYieldParticipant = (idx: number): boolean =>
      movable[idx] === 1 &&
      (states[idx].curSpeed >= stillEps - 1e-9 || states[idx].yieldS > 1e-9);
    const intentSpeed = (idx: number): number =>
      states[idx].curSpeed >= stillEps - 1e-9 ? states[idx].curSpeed : states[idx].speed;
    /** 已触发保活（连续被静止者挡住 ≥ patienceS，或仍在保活放宽窗口内） */
    const isPatient = (idx: number): boolean => {
      if (boxBlocked[idx]) return false; // 闸门正常等待不触发保活挤压
      const s = states[idx];
      return s.stillS >= patienceS - 1e-9 || s.patientS > 1e-9;
    };

    // 2) 轻量空间网格（世界坐标统一 + 3 m 格子；不按校区隔离，跨校区共用道路互相可见）
    grid.clear();
    for (let i = 0; i < nStates; i++) {
      const gx = Math.floor(snapX[i] / cell);
      const gz = Math.floor(snapZ[i] / cell);
      gridX[i] = gx;
      gridZ[i] = gz;
      const key = cellKey(gx, gz);
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    // 候选位置是否满足硬间距分级：
    // - 对方在我前方或并排（候选点沿我行进方向 along ≥ -behindAlongM）→ ≥ pairGap；
    // - 对方在我身后（along < -behindAlongM）→ 只需 ≥ hardClearanceM，避免拐角摆动被身后跟随者锁死；
    // - 被静止者挡住且自己已静止 ≥ patienceS → 前方/并排所需净距降为 hardClearanceM（保活，不重叠）；
    // - 子步起点已过近（oldDist < pairGap）沿用上一轮规则：不得低于 min(oldDist, hardClearanceM)。
    const candidateSafe = (idx: number, oldX: number, oldZ: number, newX: number, newZ: number): boolean => {
      const fx = snapFx[idx];
      const fz = snapFz[idx];
      const patient = isPatient(idx);
      const gx = Math.floor(newX / cell);
      const gz = Math.floor(newZ / cell);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const bucket = grid.get(cellKey(gx + ox, gz + oz));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (j === idx) continue;
            const jx = states[j].cx;
            const jz = states[j].cz;
            const newDist = Math.hypot(newX - jx, newZ - jz);
            const oldDist = Math.hypot(oldX - jx, oldZ - jz);
            if (oldDist >= pairGap - 1e-9) {
              const alongNew = (jx - newX) * fx + (jz - newZ) * fz;
              let need = hardGap;
              if (alongNew >= -behindAlong) {
                need = pairGap;
                if (patient && isStillPerson(j)) need = hardGap;
              }
              if (newDist < need - 1e-9) return false;
            } else {
              // 初始已过近的对：允许在安全身体净距 hardClearanceM 以上继续走动/绕行，
              // 但不允许比当前更近；避免初始站-行 (0.7~0.855) 或行-行对整帧回退卡死。
              const floorDist = Math.min(oldDist, SOCIAL.hardClearanceM);
              if (newDist < floorDist - 1e-9) return false;
            }
          }
        }
      }
      return true;
    };

    const moveGrid = (idx: number, newX: number, newZ: number): void => {
      const ngx = Math.floor(newX / cell);
      const ngz = Math.floor(newZ / cell);
      if (ngx === gridX[idx] && ngz === gridZ[idx]) return;
      const oldKey = cellKey(gridX[idx], gridZ[idx]);
      const oldBucket = grid.get(oldKey);
      if (oldBucket) {
        const pos = oldBucket.indexOf(idx);
        if (pos >= 0) oldBucket.splice(pos, 1);
      }
      const newKey = cellKey(ngx, ngz);
      const newBucket = grid.get(newKey);
      if (newBucket) newBucket.push(idx);
      else grid.set(newKey, [idx]);
      gridX[idx] = ngx;
      gridZ[idx] = ngz;
    };

    // 冲突预测：改用实际速度（va/vb 由调用方按 curSpeed/意图速度给出），
    // 静止者（速度 < stillSpeedEps）不产生「会撞上」的预测；返回最近接近时间 t（供 holdDist 用）。
    const orderedConflict = (
      a: number,
      b: number,
      va: number,
      vb: number,
    ): { t: number } | null => {
      if (!(va >= stillEps) || !(vb >= stillEps)) return null;
      const dx = snapX[b] - snapX[a];
      const dz = snapZ[b] - snapZ[a];
      const dist = Math.hypot(dx, dz);
      if (dist >= yieldDist || dist < 1e-9) return null;
      const along = dx * snapFx[a] + dz * snapFz[a];
      if (along <= 0) return null;
      const perp = -dx * snapFz[a] + dz * snapFx[a];
      // 前方锥（约 ±58° + 少量近距容差）
      if (Math.abs(perp) > along * 1.6 + 0.15) return null;
      const rvx = snapFx[b] * vb - snapFx[a] * va;
      const rvz = snapFz[b] * vb - snapFz[a] * va;
      const rv2 = rvx * rvx + rvz * rvz;
      if (rv2 < 1e-12) return null;
      const rdotv = dx * rvx + dz * rvz;
      if (rdotv >= -1e-9) return null;
      let t = -rdotv / rv2;
      if (t < 0) t = 0;
      if (t > horizon) t = horizon;
      const mx = dx + rvx * t;
      const mz = dz + rvz * t;
      return Math.hypot(mx, mz) < SOCIAL.minGapM ? { t } : null;
    };

    const offerSteer = (
      idx: number,
      base: number,
      score: number,
      otherId: number,
    ): void => {
      if (
        !steerHas[idx] ||
        score < steerScore[idx] - 1e-9 ||
        (Math.abs(score - steerScore[idx]) <= 1e-9 && otherId < steerOtherId[idx])
      ) {
        steerHas[idx] = 1;
        steerBase[idx] = base;
        steerScore[idx] = score;
        steerOtherId[idx] = otherId;
      }
    };

    /** 行走者可用的非对称横向范围（路径左法线/base 横向坐标）：靠道路侧 sidestepM，另一侧 laneM */
    const sidestepRangeOf = (idx: number): [number, number] => {
      const st = states[idx];
      const roadSign = -st.dir;
      let lo: number = roadSign < 0 ? -sidestepMax : -laneM;
      let hi: number = roadSign < 0 ? laneM : sidestepMax;
      if (network && st.mode === 'walk' && !st.closed && st.linkId && st.total > 0) {
        const link = network.links.get(st.linkId);
        if (link) {
          const sr = linkSafeRangeForState(st, link);
          lo = Math.max(lo, sr[0] - st.avoid);
          hi = Math.min(hi, sr[1] - st.avoid);
        }
      }
      return [lo, hi];
    };

    /**
     * F3 绕让静止者：行走者前方锥内（along ∈ (0, sidestepLookM]，|perp| < sidestepLateralM）
     * 存在静止学生（站立者，或移动者 stillS ≥ 0.5 s）时，选一个离当前横向最近的可行侧，
     * 使横向差 ≥ pairGap + sidestepMarginM；两侧都可行时优先道路一侧。
     * 正常找不到可行侧就原地等；仅当自己已触发保活（stillS ≥ patienceS）时退而按
     * hardClearanceM + sidestepMarginM 尝试贴近通过（仍 ≥ hardClearanceM，不重叠）。
     */
    const offerSidestep = (w: number, o: number): void => {
      if (movable[w] !== 1 || yieldStop[w] || states[w].mode !== 'walk') return;
      const walker = states[w];
      const dx = snapX[o] - snapX[w];
      const dz = snapZ[o] - snapZ[w];
      const along = dx * snapFx[w] + dz * snapFz[w];
      const perpTravel = -dx * snapFz[w] + dz * snapFx[w];
      const inForwardCone =
        along > 0 && along <= sidestepLook && Math.abs(perpTravel) < sidestepLat;
      // 兜底：保活中的学生若与静止者在硬净距附近并排/侧向互锁（不在前方锥内），
      // 也允许向可行一侧退让绕开，避免两三人静止后 0.6 m 贴身互锁。
      const relaxedSideEscape =
        !inForwardCone &&
        isPatient(w) &&
        Math.hypot(dx, dz) <= SOCIAL.hardClearanceM + 0.08;
      if (!inForwardCone && !relaxedSideEscape) return;
      // 路径左法线坐标（与 lane/avoid 同号）
      const nx = -walker.dir * snapFz[w];
      const nz = walker.dir * snapFx[w];
      const curLatTotal = walker.lane + walker.avoid;
      const latJBase = curLatTotal + dx * nx + dz * nz - walker.avoid;
      // 同向静止者还受 3b「横向 < followLateralM 即跟驰」约束：绕让净距略大于
      // followLateralM 才真正能绕过去（仍满足 ≥ pairGap + sidestepMarginM）。
      const sameDir =
        snapFx[w] * snapFx[o] + snapFz[w] * snapFz[o] > sameDot &&
        states[o].mode !== 'stand';
      const nominalGap = sameDir ? Math.max(sidestepGap, followLat + 0.02) : sidestepGap;
      if (Math.abs(walker.lane - latJBase) >= nominalGap - 1e-9) {
        // 已满足净距：保持当前横向，避免提前衰减又被拉到冲突点
        offerSteer(w, walker.lane, along, states[o].id);
        return;
      }
      const [lo, hi] = sidestepRangeOf(w);
      if (hi < lo - 1e-9) return;
      const roadSign = -walker.dir;
      const pick = (gap: number): number | null => {
        const roadTarget = latJBase + roadSign * gap;
        const otherTarget = latJBase - roadSign * gap;
        const roadOk = roadTarget >= lo - 1e-9 && roadTarget <= hi + 1e-9;
        const otherOk = otherTarget >= lo - 1e-9 && otherTarget <= hi + 1e-9;
        if (roadOk && otherOk) {
          const dr = Math.abs(roadTarget - walker.lane);
          const dO = Math.abs(otherTarget - walker.lane);
          return dO < dr - 1e-9 ? otherTarget : roadTarget;
        }
        if (roadOk) return roadTarget;
        if (otherOk) return otherTarget;
        return null;
      };
      let target = pick(nominalGap);
      if (target === null && isPatient(w)) {
        // 保活兜底只要求硬净距 hardGap（≥ hardClearanceM），不再额外加绕让余量，
        // 否则可用范围边缘的恰好可行侧会被 0.03 m 余量挤掉而无法脱困。
        const hardTargetGap = sameDir
          ? Math.max(hardGap, followLat + 0.02)
          : hardGap;
        target = pick(hardTargetGap);
      }
      if (target === null) return;
      offerSteer(
        w,
        target,
        relaxedSideEscape ? 100 + Math.hypot(dx, dz) : along,
        states[o].id,
      );
    };

    // 3z) 路口盒通行权（T3）：更新盒成员，闸门只拦「还没进盒、本子步将进盒」的 link 模式行走者
    for (let i = 0; i < nStates; i++) {
      boxBlocked[i] = 0;
      boxLinkMode[i] = 0;
      boxExitNode[i] = null;
      boxRem[i] = Infinity;
    }
    boxMembers.clear();
    for (let i = 0; i < nStates; i++) {
      const st = states[i];
      const isLinkWalker = !!(
        network &&
        st.mode === 'walk' &&
        !st.closed &&
        st.linkId &&
        st.total > 0
      );
      if (!isLinkWalker || !st.linkId) {
        st.boxNode = null;
        st.boxFrom = null;
        st.boxStartNode = null;
        st.boxStartFrom = null;
        continue;
      }
      const link = network!.links.get(st.linkId);
      if (!link) {
        st.boxNode = null;
        st.boxFrom = null;
        st.boxStartNode = null;
        st.boxStartFrom = null;
        continue;
      }
      // dir=1 沿 path 向 total（link 出口端）；dir=-1 是掉头回走，向 connector 后的入口端点 s-connectorM
      const rem =
        st.dir === 1
          ? Math.max(0, st.total - st.s)
          : Math.max(0, st.s - st.linkConnectorM);
      const exitNode = linkExitNodeKeyOf(st, link);
      const startActive =
        st.boxStartNode !== null && st.s < st.linkConnectorM + jBoxM - 1e-9;
      if (st.boxStartNode !== null && !startActive) {
        st.boxStartNode = null;
        st.boxStartFrom = null;
      }
      const endActive = rem < jBoxM - 1e-9;
      if (startActive) {
        st.boxNode = st.boxStartNode;
        st.boxFrom = st.boxStartFrom;
        const key = st.boxStartNode!;
        const from = st.boxStartFrom!;
        const arr = boxMembers.get(key);
        if (arr) arr.push({ idx: i, from });
        else boxMembers.set(key, [{ idx: i, from }]);
      }
      if (endActive) {
        if (!startActive) {
          st.boxNode = exitNode;
          st.boxFrom = st.linkId;
        }
        const arr = boxMembers.get(exitNode);
        if (arr) arr.push({ idx: i, from: st.linkId });
        else boxMembers.set(exitNode, [{ idx: i, from: st.linkId }]);
      }
      if (!startActive && !endActive) {
        st.boxNode = null;
        st.boxFrom = null;
      }
      boxLinkMode[i] = 1;
      boxExitNode[i] = exitNode;
      boxRem[i] = rem;
    }

    for (let i = 0; i < nStates; i++) {
      if (!boxLinkMode[i]) continue;
      if (blockedRest[i] || doneRest[i]) continue;
      const st = states[i];
      if (st.speed <= 0) {
        st.holdS = 0;
        continue;
      }
      // 已在盒内（含短 link 仍占用的起点盒）永不被闸门拦
      if (st.boxNode !== null) {
        st.holdS = 0;
        continue;
      }
      const r = boxRem[i];
      if (r < jBoxM - 1e-9) {
        st.holdS = 0;
        continue;
      }
      const step = st.speed * dtSub;
      if (!(r - step < jBoxM)) {
        st.holdS = 0;
        continue;
      }
      const targetNode = boxExitNode[i];
      const myFrom = st.linkId!;
      const link = network!.links.get(myFrom);
      if (!targetNode || !link) {
        st.holdS = 0;
        continue;
      }
      // 条件 A（路口盒容量 1）：盒内不得有任何人——不分来向、不分正反两向。
      // 上一版允许「饥饿例外」在盒内还有别的来向时放行，PM 复验发现这会让两个来向在盒内
      // 对穿、在 0.6 m 硬下限互相锁死（带机器狗的极端档 330 s 起南校 R384/R388/R367 卡 5~7 人；
      // 北校 N176 四来向同时到达时两人互换 link 后永久互锁）。改为严格单 occupancy。
      const members = boxMembers.get(targetNode) ?? [];
      let occupied = false;
      for (let k = 0; k < members.length; k++) {
        if (members[k].idx !== i) {
          occupied = true;
          break;
        }
      }

      // 条件 A2（排水让行）：别的来向有「等够久」的候车者（holdS >= boxMaxWaitS）且等待优先级
      // （等得更久优先，并列时学号小优先）高于我时，我在停止线外让行，让盒内的人先清空，
      // 等盒空了就轮到等待最久的来向。等待超过 2×boxMaxWaitS 视为出口长期被占，
      // 不再占用排水名额，避免它把整个路口拖死。
      const effHold = (idx: number): number => {
        const h = states[idx].holdS;
        return h >= 2 * boxMaxWaitS - 1e-9 ? 0 : h;
      };
      let drain = false;
      if (!occupied) {
        const myHold = effHold(i);
        for (let w = 0; w < nStates; w++) {
          if (w === i) continue;
          if (boxExitNode[w] !== targetNode) continue;
          const ws = states[w];
          if (ws.linkId === myFrom) continue;
          const hw = effHold(w);
          if (hw < boxMaxWaitS - 1e-9) continue;
          if (hw > myHold + 1e-9 || (Math.abs(hw - myHold) <= 1e-9 && ws.id < st.id)) {
            drain = true;
            break;
          }
        }
      }

      // 条件 B（出口有位置）：出口走廊内不得有静止的行走/奔跑者。
      let bGate = false;
      if (!occupied && !drain) {
        const chosen = chooseExitLink(st, network!, link, linkExitNodes(st, link));
        if (chosen) {
          const oriented = orientLink(chosen.link, chosen.entryKey);
          const maxD = Math.min(exitClearM, oriented.total);
          const steps = Math.max(1, Math.ceil(maxD / 0.25));
          for (let sIdx = 0; sIdx <= steps; sIdx++) {
            const d = Math.min(maxD, (sIdx / steps) * maxD);
            const sp = samplePath(oriented.line, oriented.cum, d, false);
            const gx0 = Math.floor((sp.x - exitClearRadius) / cell);
            const gx1 = Math.floor((sp.x + exitClearRadius) / cell);
            const gz0 = Math.floor((sp.z - exitClearRadius) / cell);
            const gz1 = Math.floor((sp.z + exitClearRadius) / cell);
            for (let gx = gx0; gx <= gx1; gx++) {
              for (let gz = gz0; gz <= gz1; gz++) {
                const bucket = grid.get(cellKey(gx, gz));
                if (!bucket) continue;
                for (let b = 0; b < bucket.length; b++) {
                  const j = bucket[b];
                  if (j === i) continue;
                  const o = states[j];
                  if (o.mode === 'stand') continue;
                  // 同在停止线外被闸门拦下候车的人不是「出口占位者」：他们只是在排队等进盒，
                  // 若把他们算进出口走廊会形成多来向循环等待（如 R384/R388/R367 三向互锁）。
                  if (o.holdS > 1e-9) continue;
                  const stationary =
                    o.curSpeed < stillEps - 1e-9 ||
                    o.stillS >= SOCIAL.stillHalfS - 1e-9;
                  if (!stationary) continue;
                  if (Math.hypot(o.cx - sp.x, o.cz - sp.z) <= exitClearRadius + 1e-9) {
                    bGate = true;
                  }
                }
              }
            }
          }
        }
      }

      if (occupied || drain || bGate) {
        boxBlocked[i] = 1;
        st.holdS += dtSub;
      } else {
        st.holdS = 0;
        // 本子步已放行的人立刻占住该盒（容量 1），同一子步内后面的人看到的是「盒内有人」
        const arr = boxMembers.get(targetNode);
        if (arr) arr.push({ idx: i, from: myFrom });
        else boxMembers.set(targetNode, [{ idx: i, from: myFrom }]);
      }
    }

    // 3) 成对检查：跟驰截断 / 最小间距截断 / 对向交叉让行 / 站立避让
    for (let i = 0; i < nStates; i++) {
      const sti = states[i];
      const ix = Math.floor(snapX[i] / cell);
      const iz = Math.floor(snapZ[i] / cell);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const bucket = grid.get(cellKey(ix + ox, iz + oz));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (j <= i) continue;
            const stj = states[j];
            const mi = moving[i] === 1;
            const mj = moving[j] === 1;
            if (!mi && !mj) continue;
            const dx = snapX[j] - snapX[i];
            const dz = snapZ[j] - snapZ[i];
            const dist = Math.hypot(dx, dz);
            if (dist > cell * 3) continue;

            // 3a) 任意移动者与对方保持中心距的位移截断（保守按对方本子步起点）：
            // 只对前方/并排（along ≥ -behindAlong）生效；初始就已过近（dist < pairGap）的对
            // 改用 hardClearanceM 下限给逃生留空间；被静止者挡住且自己已触发保活（patient）
            // 时所需净距从 pairGap 降到 hardClearanceM（只对静止者，对方仍在动仍用 pairGap）。
            const gapFor = (self: StudentState, selfIdx: number, otherIdx: number): number => {
              if (dist < pairGap - 1e-9) return Math.min(pairGap, hardGap);
              if (isPatient(selfIdx) && isStillPerson(otherIdx)) return hardGap;
              return pairGap;
            };
            if (mi) {
              const along = dx * snapFx[i] + dz * snapFz[i];
              if (along >= -behindAlong) {
                const capGap = gapFor(sti, i, j);
                const perp = -dx * snapFz[i] + dz * snapFx[i];
                const ap = Math.abs(perp);
                if (ap < capGap - 1e-9) {
                  const need = Math.sqrt(Math.max(0, capGap * capGap - ap * ap));
                  const allowed = Math.max(0, along - need);
                  if (allowed < cap[i]) cap[i] = allowed;
                }
              }
            }
            if (mj) {
              const along = -dx * snapFx[j] - dz * snapFz[j];
              if (along >= -behindAlong) {
                const capGap = gapFor(stj, j, i);
                const perp = dx * snapFz[j] - dz * snapFx[j];
                const ap = Math.abs(perp);
                if (ap < capGap - 1e-9) {
                  const need = Math.sqrt(Math.max(0, capGap * capGap - ap * ap));
                  const allowed = Math.max(0, along - need);
                  if (allowed < cap[j]) cap[j] = allowed;
                }
              }
            }

            // 3b) 同向跟驰：取前方最近者，纵向间距 ≥ minGap（绝对位移上限）
            let followRel = false;
            if (mi && mj) {
              const dot = snapFx[i] * snapFx[j] + snapFz[i] * snapFz[j];
              if (dot > sameDot) {
                const bothClosed =
                  sti.closed && stj.closed && Math.abs(sti.total - stj.total) < 1e-3 && sti.total > 0;
                let alongIJ: number;
                if (bothClosed) {
                  alongIJ = positiveMod(stj.s - sti.s, sti.total);
                } else {
                  alongIJ = dx * snapFx[i] + dz * snapFz[i];
                }
                const perpI = Math.abs(-dx * snapFz[i] + dz * snapFx[i]);
                if (perpI < followLat && alongIJ > 1e-9 && alongIJ < lookAhead) {
                  followRel = true;
                  const allowed = Math.max(0, alongIJ - pairGap);
                  if (allowed < cap[i]) cap[i] = allowed;
                }
                let alongJI: number;
                if (bothClosed) {
                  alongJI = positiveMod(sti.s - stj.s, stj.total);
                } else {
                  alongJI = -dx * snapFx[j] - dz * snapFz[j];
                }
                const perpJ = Math.abs(dx * snapFz[j] - dz * snapFx[j]);
                if (perpJ < followLat && alongJI > 1e-9 && alongJI < lookAhead) {
                  followRel = true;
                  const allowed = Math.max(0, alongJI - pairGap);
                  if (allowed < cap[j]) cap[j] = allowed;
                }
              }
            }

            // 3c) 对向/交叉：预测进入 minGap 则学号小者先行、学号大者停下让行。
            // 只用实际速度预测（静止者不产生预测、不是让行对象）；让行者若已贴近/越过
            // 预测冲突点（剩余距离 < holdDistM）则不主动停，继续清出路口（先出后进）。
            if (mi && mj && !followRel) {
              // 冲突预测用实际速度 / 让行意图速度：静止者是障碍（走 F3）、不是让行对象；
              // 让行只由「对方正在移动且我前方锥会撞上」触发（先出后进逻辑见 holdDist）。
              const iCanYield = isYieldParticipant(i) && isActuallyMoving(j);
              const jCanYield = isYieldParticipant(j) && isActuallyMoving(i);
              const cIJ = iCanYield
                ? orderedConflict(i, j, intentSpeed(i), states[j].curSpeed)
                : null;
              const cJI = jCanYield
                ? orderedConflict(j, i, intentSpeed(j), states[i].curSpeed)
                : null;
              if (cIJ || cJI) {
                if (sti.id > stj.id) {
                  if (cIJ && intentSpeed(i) * cIJ.t >= holdDist - 1e-9) {
                    yieldStop[i] = 1;
                  }
                } else if (cJI && intentSpeed(j) * cJI.t >= holdDist - 1e-9) {
                  yieldStop[j] = 1;
                }
              }
              if (dist < yieldDist && !isStillPerson(i) && !isStillPerson(j)) {
                if (sti.mode === 'walk') {
                  // 统一换算到「路径左法线」坐标（横向偏移的正方向），dir=-1 时符号翻转
                  const perpI = sti.dir * (-dx * snapFz[i] + dz * snapFx[i]);
                  const base =
                    Math.abs(perpI) > 0.15
                      ? (perpI > 0 ? -1 : 1) * laneM
                      : -sti.dir * laneM;
                  offerSteer(i, base, dist, stj.id);
                }
                if (stj.mode === 'walk') {
                  const perpJ = stj.dir * (dx * snapFz[j] - dz * snapFx[j]);
                  const base =
                    Math.abs(perpJ) > 0.15
                      ? (perpJ > 0 ? -1 : 1) * laneM
                      : -stj.dir * laneM;
                  offerSteer(j, base, dist, sti.id);
                }
              }
            }

            // 3d) F3 绕让静止者（站立者或被挡住/排队/让行停住的移动者）：
            // 行走者前方锥内主动横向绕让到横向净距 ≥ pairGap + margin（可行侧优先道路一侧）。
            if (isStillPerson(j) && moving[i] === 1 && sti.mode === 'walk') {
              offerSidestep(i, j);
            }
            if (isStillPerson(i) && moving[j] === 1 && stj.mode === 'walk') {
              offerSidestep(j, i);
            }
          }
        }
      }
    }

    // 4) 逐人推进（状态数组顺序固定；逐个与已更新/未更新的当前邻居做硬性 minGap 验收）
    for (let i = 0; i < nStates; i++) {
      if (doneRest[i]) continue;
      const st = states[i];
      if (st.mode === 'stand' || st.path.length < 2) continue;
      const linkMode = !!(network && st.mode === 'walk' && !st.closed && st.linkId && st.total > 0);
      const oldX = st.cx;
      const oldZ = st.cz;
      const saved = {
        s: st.s,
        dir: st.dir,
        roadId: st.roadId,
        roadEnd: st.roadEnd,
        linkId: st.linkId,
        linkForward: st.linkForward,
        linkConnectorM: st.linkConnectorM,
        switchCount: st.switchCount,
        switchCooldownS: st.switchCooldownS,
        prevLinkId: st.prevLinkId,
        avoid: st.avoid,
        avoidSide: st.avoidSide,
        lane: st.lane,
        social: st.social,
        cx: st.cx,
        cz: st.cz,
        cyaw: st.cyaw,
        turnS: st.turnS,
        path: st.path,
        cum: st.cum,
        total: st.total,
        throughStart: st.throughStart,
        boxNode: st.boxNode,
        boxFrom: st.boxFrom,
        boxStartNode: st.boxStartNode,
        boxStartFrom: st.boxStartFrom,
      };

      const here = samplePath(st.path, st.cum, st.s, st.closed);
      const near = nearestDog(here.x, here.z, dogs, A.radiusM);
      let speedScale = 1;
      let targetAvoid = 0;
      if (near) {
        const nx = -here.tz;
        const nz = here.tx;
        // 沿法线 / 沿前进方向分解「人 → 狗」的相对位置（dx 是「人减狗」）
        const dot = near.dx * nx + near.dz * nz;
        const lateralGap = Math.abs(dot);
        const along = near.dx * here.tx + near.dz * here.tz;
        // 滞回：只有狗明确在另一侧（>0.35 m）才换边，否则保持上一次的让位方向
        if (lateralGap > 0.35) st.avoidSide = dot > 0 ? 1 : -1;

        const strength = Math.max(0, 1 - near.dist / A.radiusM);
        // 需要让出多少，才能与狗拉开 1.1 m 的横向间距
        const need = Math.max(0, 1.1 - lateralGap);
        targetAvoid = st.avoidSide * Math.min(A.maxLateralM, need + 0.35 * strength);

        const dogAhead = along < 0 && -along < 2.2;
        if (dogAhead && lateralGap < 0.9 && near.dist < 2.0) {
          // 狗就堵在正前方：先停下来侧移，让开后再走（继续走会直接撞上去）
          speedScale = 0;
        } else if (near.dist < A.slowM) {
          speedScale = 0.2;
        } else {
          speedScale = 1 - 0.4 * strength;
        }
      }

      // 路口前把横向避让收回，且永远不超出端点处不穿楼的安全区间
      let endpointSafe: [number, number] | null = null;
      let remaining = Infinity;
      if (linkMode && network) {
        const link = network.links.get(st.linkId!);
        if (link) {
          endpointSafe = linkExitSafe(st, link);
          remaining = st.dir === 1 ? st.total - st.s : st.s;
          if (remaining < JUNCTION_AVOID_FADE_M) {
            const fade =
              remaining <= 0 ? 0 : smoothstep01(remaining / JUNCTION_AVOID_FADE_M);
            targetAvoid *= fade;
            targetAvoid = clamp(targetAvoid, endpointSafe[0], endpointSafe[1]);
          }
        }
      }
      st.avoid += (targetAvoid - st.avoid) * kAvoid;
      if (linkMode && endpointSafe && remaining < JUNCTION_AVOID_CLAMP_M) {
        st.avoid = clamp(st.avoid, endpointSafe[0], endpointSafe[1]);
      }

      // 位移 = 期望位移 ∩ 跟驰/间距上限 ∩ 让行（高学号停；不再后退，同一路径段 s 只单调前进）
      let ds = blockedRest[i] ? 0 : st.speed * speedScale * dtSub;
      if (boxBlocked[i]) {
        // 路口盒闸门拦下：本子步停在停止线外，不计入让行等待、不触发保活挤压
        ds = 0;
        st.yieldS = 0;
      } else if (yieldStop[i]) {
        if (st.yieldS < yieldMax - 1e-9) {
          ds = 0;
          st.yieldS = Math.min(yieldMax + dtSub, st.yieldS + dtSub);
        }
        // 超过 yieldMaxS：不再让行，按普通移动者前进（防饿死），安全由 F3/F4 兜底
      } else {
        st.yieldS = 0;
      }
      if (!boxBlocked[i] && cap[i] < ds) ds = Math.max(0, cap[i]);
      if (ds < 1e-3) ds = 0; // 亚毫米级残量视为停住（curSpeed/stillS 才如实反映被挡）

      if (ds > 0) {
        const availFwd = st.dir === 1 ? saved.total - saved.s : saved.s;
        const advance = st.closed
          ? Math.min(ds, saved.total)
          : Math.min(ds, Math.max(0, availFwd));
        st.s += st.dir * ds;
        if (st.closed) {
          st.s = positiveMod(st.s, st.total);
        } else if (linkMode && network) {
          const atEnd = st.s >= st.total;
          const atStart = st.s <= 0;
          if (atEnd || atStart) {
            st.s = atEnd ? st.total : 0;
            const link = network.links.get(st.linkId!);
            if (link) {
              const safe = linkExitSafe(st, link);
              const rem = st.dir === 1 ? st.total - st.s : st.s;
              if (rem < JUNCTION_AVOID_CLAMP_M) {
                st.avoid = clamp(st.avoid, safe[0], safe[1]);
              }
              // 等横向让位收回到 ~0 再换路，避免把带 avoid 的实际坐标当连接段起点
              if (Math.abs(st.avoid) <= AVOID_SWITCH_EPS) {
                const nodeKeys = linkExitNodes(st, link);
                handleLinkEnd(st, network, nodeKeys);
                doneRest[i] = 1;
              }
            }
          }
        } else if (st.s >= st.total) {
          st.s = st.total;
          st.dir = -1;
          st.turnS = 0.45;
          doneRest[i] = 1;
        } else if (st.s <= 0) {
          st.s = 0;
          st.dir = 1;
          st.turnS = 0.45;
          doneRest[i] = 1;
        }
        moved[i] = advance;
      }

      const p = samplePath(st.path, st.cum, st.s, st.closed);
      let safeLocal: [number, number] | null = null;
      if (linkMode && network) {
        const link = network.links.get(st.linkId!);
        if (link) {
          const rem = st.dir === 1 ? st.total - st.s : st.s;
          if (rem < JUNCTION_AVOID_CLAMP_M) {
            const safe = linkExitSafe(st, link);
            st.avoid = clamp(st.avoid, safe[0], safe[1]);
          }
          safeLocal = linkSafeRangeForState(st, link);
        }
      }

      // 分向靠右车道 + 社交侧让/静止绕让：非狗横向偏移采用非对称范围——
      // 靠道路一侧最多 sidestepM，另一侧最多 laneM（dir=-1 时符号相反），
      // 再与 link 的建筑安全横向区间取交集；车道偏移在 laneFadeM 内收回，
      // 社交侧让在 lateralFadeM 内收回，保证换路端点连续。
      // 同路直行切点（throughStart / exitIsStraightThrough）横向连续，不收回 0：
      // 否则对向/同路车流在 link 切点收拢到中心线互相锁死；真正转向/掉头端点仍收回 0。
      let endThrough = false;
      if (!st.closed && linkMode && network && st.total - st.s < SOCIAL.laneFadeM) {
        const link = network.links.get(st.linkId!);
        if (link) endThrough = cachedExitStraight(i, link);
      }
      const startThrough = !st.closed && st.throughStart;
      const fadeStartRem = startThrough ? Infinity : st.s;
      const fadeEndRem = endThrough ? Infinity : Math.max(0, st.total - st.s);
      const effectiveFadeDist = Math.min(fadeStartRem, fadeEndRem);
      const laneFade = st.closed
        ? 0
        : effectiveFadeDist === Infinity
          ? 1
          : smoothstep01(effectiveFadeDist / SOCIAL.laneFadeM);
      const laneRaw = st.mode === 'walk' ? -st.dir * laneM * laneFade : 0;
      const steerFade = st.closed
        ? 1
        : effectiveFadeDist === Infinity
          ? 1
          : smoothstep01(effectiveFadeDist / SOCIAL.lateralFadeM);
      const targetBase = steerHas[i] ? steerBase[i] * steerFade : laneRaw;
      // 有社交侧让时从「上一帧实际横向」平滑到目标，避免从 laneRaw 反侧起步
      // （否则站立在右侧时会先被车道偏移推向站立者，候选被拒后永远回退）；无侧让时车道直接跟随 + 残差衰减。
      let base: number;
      if (steerHas[i]) {
        base = st.lane + (targetBase - st.lane) * kSocial;
      } else {
        base = laneRaw + st.social * (1 - kSocial);
      }
      const roadSign = -st.dir;
      const latMin: number = roadSign < 0 ? -sidestepMax : -laneM;
      const latMax: number = roadSign < 0 ? laneM : sidestepMax;
      base = clamp(base, latMin, latMax);
      if (safeLocal) {
        st.avoid = clamp(st.avoid, safeLocal[0], safeLocal[1]);
        const lo = safeLocal[0] - st.avoid;
        const hi = safeLocal[1] - st.avoid;
        base = clamp(base, lo, hi);
      }
      if (!st.closed && effectiveFadeDist !== Infinity && effectiveFadeDist <= 1e-6) {
        base = 0;
        st.social = 0;
      }
      st.lane = base;
      st.social = base - laneRaw;

      const nrm = smoothLeftNormal(st.path, st.cum, st.s, st.closed);
      const totalLateral = st.lane + st.avoid;
      const newX = p.x + nrm.nx * totalLateral;
      const newZ = p.z + nrm.nz * totalLateral;
      if (candidateSafe(i, oldX, oldZ, newX, newZ)) {
        st.cx = newX;
        st.cz = newZ;
        moveGrid(i, newX, newZ);
      } else {
        // 主候选被拒：本子步尚未真正前进，moved 必须归零（只有落地的前进才计入 curSpeed；
        // 否则会被误记为「正在移动」，导致别人不让行/不绕让、也触发不了 patient 保活）。
        moved[i] = 0;
        // 本子步候选会破坏 minGap：整体回退到子步初状态（保持路径/换路一致）
        st.s = saved.s;
        st.dir = saved.dir;
        st.roadId = saved.roadId;
        st.roadEnd = saved.roadEnd;
        st.linkId = saved.linkId;
        st.linkForward = saved.linkForward;
        st.linkConnectorM = saved.linkConnectorM;
        st.switchCount = saved.switchCount;
        st.switchCooldownS = saved.switchCooldownS;
        st.prevLinkId = saved.prevLinkId;
        st.avoid = saved.avoid;
        st.avoidSide = saved.avoidSide;
        st.lane = saved.lane;
        st.social = saved.social;
        st.cx = saved.cx;
        st.cz = saved.cz;
        st.cyaw = saved.cyaw;
        st.turnS = saved.turnS;
        st.path = saved.path;
        st.cum = saved.cum;
        st.total = saved.total;
        st.throughStart = saved.throughStart;
        st.boxNode = saved.boxNode;
        st.boxFrom = saved.boxFrom;
        st.boxStartNode = saved.boxStartNode;
        st.boxStartFrom = saved.boxStartFrom;
        doneRest[i] = 0;

        // 回退后的逃生尝试：保持合法前进（不触发换路/掉头），横向依次尝试
        // 「原横向 → 社交侧让目标 → 车道 → 左右满偏 → 居中」，全部夹在 link 安全区间，
        // 找到不破坏 minGap 的候选即落地，避免静态站立者/受限通道把行人整帧锁死。
        // 若候选被拒且当前横向绕让/保活可用，允许原地横向逃生（尤其在 link 端点：
        // 换路后中心点被占时先侧移让开，仍逐点夹在安全区间内、不穿楼、不重叠）。
        const stepDs = Number.isFinite(ds) ? ds : 0;
        if (stepDs > 0 && !st.closed) {
          const sNew = clamp(saved.s + saved.dir * stepDs, 0, saved.total);
          const fbRoadSign = -saved.dir;
          const fbMin: number = fbRoadSign < 0 ? -sidestepMax : -laneM;
          const fbMax: number = fbRoadSign < 0 ? laneM : sidestepMax;
          const tryEscapeAt = (sTarget: number, forward: boolean): boolean => {
            const pNew = samplePath(saved.path, saved.cum, sTarget, false);
            const fbRem = Math.min(sTarget, Math.max(0, saved.total - sTarget));
            const fbLaneFade = smoothstep01(fbRem / SOCIAL.laneFadeM);
            const fbLaneRaw = st.mode === 'walk' ? -saved.dir * laneM * fbLaneFade : 0;
            const fbSteerFade = smoothstep01(fbRem / SOCIAL.lateralFadeM);
            let fbSafe: [number, number] | null = null;
            if (linkMode && network && saved.linkId) {
              const fbLink = network.links.get(saved.linkId);
              if (fbLink) {
                const localS = clamp(sTarget - saved.linkConnectorM, 0, fbLink.total);
                const canonicalS = saved.linkForward === 1 ? localS : fbLink.total - localS;
                const canonical = linkSafeRange(fbLink, canonicalS);
                fbSafe = saved.linkForward === 1 ? canonical : [-canonical[1], -canonical[0]];
              }
            }
            const fbAvoid = fbSafe ? clamp(saved.avoid, fbSafe[0], fbSafe[1]) : saved.avoid;
            const fbNrm = smoothLeftNormal(saved.path, saved.cum, sTarget, false);
            const candidates: number[] = [];
            const addCand = (v: number) => {
              if (!Number.isFinite(v)) return;
              let c = clamp(v, fbMin, fbMax);
              if (fbSafe) c = clamp(c, fbSafe[0] - fbAvoid, fbSafe[1] - fbAvoid);
              if (!candidates.some((x) => Math.abs(x - c) < 1e-6)) candidates.push(c);
            };
            if (forward) {
              addCand(saved.lane);
              if (steerHas[i]) addCand(steerBase[i] * fbSteerFade);
              addCand(fbLaneRaw);
              addCand(fbMax);
              addCand(fbMin);
              addCand(0);
            } else {
              for (const c of [steerBase[i], fbMax, fbMin, 0, fbLaneRaw]) addCand(c);
            }
            // 再按 0.1 m 细扫可行横向（端点被两名候车者夹住时只有中间窄缝可通行）
            for (let v = fbMin; v <= fbMax + 1e-9; v += 0.1) addCand(v);
            for (const cand of candidates) {
              if (!forward && Math.abs(cand - saved.lane) < 1e-6) continue;
              const fx = pNew.x + fbNrm.nx * (cand + fbAvoid);
              const fz = pNew.z + fbNrm.nz * (cand + fbAvoid);
              if (!candidateSafe(i, oldX, oldZ, fx, fz)) continue;
              st.s = sTarget;
              st.avoid = fbAvoid;
              st.lane = cand;
              st.social = cand - fbLaneRaw;
              st.cx = fx;
              st.cz = fz;
              moveGrid(i, fx, fz);
              if (forward) moved[i] = Math.abs(sTarget - saved.s);
              return true;
            }
            return false;
          };
          if (sNew !== saved.s) tryEscapeAt(sNew, true);
          if (moved[i] === 0 && (steerHas[i] || isPatient(i))) {
            tryEscapeAt(saved.s, false);
          }
        }
      }
    }

    // 5) 更新实际速度 / 连续静止 / 让行等待 / 保活窗口（按子步推进）
    for (let i = 0; i < nStates; i++) {
      const st = states[i];
      if (st.mode === 'stand' || st.path.length < 2) {
        st.curSpeed = 0;
        st.stillS += dtSub;
        st.yieldS = 0;
        if (st.patientS > 0) st.patientS = Math.max(0, st.patientS - dtSub);
        continue;
      }
      const v = moved[i] / dtSub;
      st.curSpeed = v;
      if (v < stillEps) st.stillS += dtSub;
      else st.stillS = 0;
      if (!boxBlocked[i] && st.stillS >= patienceS - 1e-9) {
        st.patientS = Math.max(st.patientS, patienceHoldS);
      } else if (st.patientS > 0) {
        st.patientS = Math.max(0, st.patientS - dtSub);
      }
      if (boxBlocked[i] || doneRest[i] || blockedRest[i] || !yieldStop[i]) st.yieldS = 0;
    }
  }

  // 朝向一帧平滑一次（与原实现同口径）
  const kYaw = 1 - Math.exp(-dt / 0.12);
  for (const st of states) {
    if (st.mode === 'stand' || st.path.length < 2) continue;
    const p = samplePath(st.path, st.cum, st.s, st.closed);
    const targetYaw = Math.atan2(p.tx * st.dir, p.tz * st.dir);
    let diff = targetYaw - st.cyaw;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    st.cyaw += diff * kYaw;
  }
}
