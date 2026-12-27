/**
 * 调度快照 → 地图位姿的适配器
 *
 * 地图页拿到的是每 100~200 ms 一帧的调度快照（纯数据），这里负责把
 * 「第 i 台犬在某条路段的第几成」换算成可以喂给 Three.js 的坐标与朝向，
 * 并且保证切换任务时不出现「瞬移 / 跳回出发点 / NaN」。
 *
 * 做法（也是报告里要写的「平滑接管」）：
 *   1. 行驶目标由 leg.path + leg.progress 按折线弧长计算，不信任直线追赶目标点；
 *   2. 只对弧长做指数平滑，且每帧位移不超过配置巡航速度，拐弯也始终在线段上；
 *   3. 朝向跟随显示位置所在的线段，路段为空时保持上一帧朝向；
 *   4. 服务/待命固定在任务点/当前点；抢占后的新路已包含当前位置，投影接续而不回出发点。
 *
 * 纯 TS、不 import three，node 里可以直接跑测试。
 */

import type { OpsSnapshot, RobotStatus, RobotView } from './queue';
import type { CampusKey } from './types';

export interface FollowPose {
  robotId: number;
  campus: CampusKey;
  x: number;
  z: number;
  yaw: number;
  /** 步态速度：巡航速度×当前仿真倍速；暂停/处置/待命为 0 */
  speedMps: number;
  status: RobotStatus;
  /** 当前任务进度 0..1 */
  progress: number;
  remainS: number;
  doneCount: number;
  taskId: string | null;
  taskLabel: string | null;
  taskLevel: number | null;
  node: string;
  /** 快照给的目标点（调试用） */
  target: [number, number];
  /** 目标点被换过几次（抢占/换任务计数，测试用） */
  switches: number;
  /** 是否本帧才出现（首帧直接落位，不做追赶动画） */
  spawned: boolean;
}

export interface OpsFollowMeta {
  running?: boolean;
  speed?: number;
}

export interface OpsFollowOptions {
  /** 基础巡航速度；实际位速/步态还要乘用户选择的仿真倍速 */
  cruiseMps?: number;
  /** 弧长指数平滑时间常数（s），绝不平滑 x/z 直线 */
  smoothS?: number;
  /** 朝向平滑时间常数（s） */
  yawSmoothS?: number;
  /** 连续多少帧缺席才移除（防止偶发丢帧导致狗消失又出现） */
  absentGrace?: number;
}

interface Entry {
  robotId: number;
  campus: CampusKey;
  x: number;
  z: number;
  yaw: number;
  /** 上一帧目标，用于识别「换任务」 */
  targetX: number;
  targetZ: number;
  desiredYaw: number | null;
  status: RobotStatus;
  progress: number;
  remainS: number;
  doneCount: number;
  taskId: string | null;
  taskLabel: string | null;
  taskLevel: number | null;
  node: string;
  switches: number;
  missing: number;
  speed: number;
  spawned: boolean;
  /** 当前路段标识（from>to），与 taskId 一起判断「是不是换任务了」 */
  legKey: string;
  /** 当前折线及显示/目标弧长；非行驶状态为 null */
  route: Route | null;
  arcM: number;
  targetArcM: number;
}

interface Route {
  path: [number, number][];
  cum: number[];
  lengthM: number;
}

const DEFAULTS: Required<OpsFollowOptions> = {
  cruiseMps: 1.2,
  smoothS: 0.22,
  yawSmoothS: 0.18,
  absentGrace: 3,
};

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 归一化到 (-π, π] */
function wrapAngle(a: number): number {
  if (!Number.isFinite(a)) return 0;
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x <= -Math.PI) x += Math.PI * 2;
  return x;
}

/** 朝 a 转向 b（最短弧） */
function turnToward(a: number, b: number, t: number): number {
  return wrapAngle(a + wrapAngle(b - a) * clamp01(t));
}

function makeRoute(leg: { path: [number, number][] } | null): Route | null {
  if (!leg || !Array.isArray(leg.path) || leg.path.length < 2) return null;
  const path = leg.path.map((p) => [num(p?.[0], 0), num(p?.[1], 0)] as [number, number]);
  const cum = [0];
  for (let i = 1; i < path.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  }
  return { path, cum, lengthM: cum[cum.length - 1] };
}

function clampArc(route: Route, s: number): number {
  return Math.max(0, Math.min(route.lengthM, num(s, 0)));
}

/** 按实际折线弧长取点，不能按“点数比例”或目标点直线插值。 */
function pointAt(route: Route, s: number): [number, number] {
  const at = clampArc(route, s);
  for (let i = 0; i < route.path.length - 1; i++) {
    const a = route.path[i];
    const b = route.path[i + 1];
    const len = route.cum[i + 1] - route.cum[i];
    if (len <= 1e-9 || at > route.cum[i + 1]) continue;
    const t = (at - route.cum[i]) / len;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  return [...route.path[route.path.length - 1]];
}

function yawAt(route: Route, s: number): number | null {
  const at = clampArc(route, s);
  for (let i = 0; i < route.path.length - 1; i++) {
    const a = route.path[i];
    const b = route.path[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    if (Math.hypot(dx, dz) <= 1e-9 || at > route.cum[i + 1]) continue;
    // 与场景一致：狗默认朝 +Z，朝向角 = atan2(dx, dz)
    return Math.atan2(dx, dz);
  }
  return null;
}

/** 换路段时把当前位置投到新折线上；抢占路径首点通常就是当前位置，因此弧长从 0 接续。 */
function nearestArc(route: Route, x: number, z: number): number {
  let bestDist = Number.POSITIVE_INFINITY;
  let bestArc = 0;
  for (let i = 0; i < route.path.length - 1; i++) {
    const a = route.path[i];
    const b = route.path[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len2 = dx * dx + dz * dz;
    if (len2 <= 1e-12) continue;
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / len2));
    const px = a[0] + dx * t;
    const pz = a[1] + dz * t;
    const dist = (x - px) ** 2 + (z - pz) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      bestArc = route.cum[i] + Math.sqrt(len2) * t;
    }
  }
  return bestArc;
}

/** 路段在给定进度处的行进方向（按弧长定位所在线段） */
export function legYaw(leg: { path: [number, number][]; progress: number } | null): number | null {
  const route = makeRoute(leg);
  return route ? yawAt(route, clamp01(leg?.progress ?? 0) * route.lengthM) : null;
}

/**
 * 跟着调度快照走的地图侧模型。
 * scene.ts 每帧调用 step(dt)，把返回的位姿写到 RobotRig 上。
 */
export class OpsFollower {
  private readonly opts: Required<OpsFollowOptions>;
  private readonly entries = new Map<number, Entry>();
  private lastTS: number | null = null;
  private lastSeq = -1;
  private running = true;
  private speed = 1;

  constructor(opts: OpsFollowOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  get size(): number {
    return this.entries.size;
  }

  get timeS(): number | null {
    return this.lastTS;
  }

  /** 收入一帧快照：只更新目标，不动画面（位移在 step 里做） */
  apply(snap: OpsSnapshot, meta: OpsFollowMeta = {}): void {
    if (!snap || !Array.isArray(snap.robots)) return;
    this.running = meta.running ?? true;
    this.speed = Math.max(1, Math.min(10, num(meta.speed, 1)));
    const tS = num(snap.tS, this.lastTS ?? 0);
    // 调度台重置 / 换 seed / 换犬数：仿真时间倒流，按新一轮处理
    if (this.lastTS !== null && tS + 1 < this.lastTS) {
      this.entries.clear();
      this.lastSeq = -1;
    }
    const seq = num(snap.seq, this.lastSeq + 1);
    // 乱序消息（同一 channel 理论上按序，但别赌）直接丢
    if (seq < this.lastSeq) return;
    this.lastSeq = seq;
    this.lastTS = tS;

    const seen = new Set<number>();
    for (const rv of snap.robots) {
      if (!rv || typeof rv.id !== 'number') continue;
      seen.add(rv.id);
      const route = rv.status === 'travel' || rv.status === 'returning' ? makeRoute(rv.leg ?? null) : null;
      const targetArc = route ? clamp01(rv.leg?.progress ?? 0) * route.lengthM : 0;
      const target = route ? pointAt(route, targetArc) : this.targetOf(rv);
      const yaw = route ? yawAt(route, targetArc) : null;
      const exist = this.entries.get(rv.id);
      if (!exist) {
        // 首次出现：直接落在目标点，避免从 (0,0) 或出生点滑过来
        this.entries.set(rv.id, {
          robotId: rv.id,
          campus: rv.campus,
          x: target[0],
          z: target[1],
          yaw: yaw ?? 0,
          targetX: target[0],
          targetZ: target[1],
          desiredYaw: yaw,
          status: rv.status,
          progress: clamp01(rv.progress),
          remainS: Math.max(0, num(rv.remainS, 0)),
          doneCount: num(rv.doneCount, 0),
          taskId: rv.taskId ?? null,
          taskLabel: rv.taskLabel ?? null,
          taskLevel: rv.taskLevel ?? null,
          node: rv.node ?? '',
          switches: 0,
          missing: 0,
          speed: 0,
          spawned: true,
          legKey: rv.leg ? `${rv.leg.from}>${rv.leg.to}` : '',
          route,
          arcM: targetArc,
          targetArcM: targetArc,
        });
        continue;
      }
      exist.campus = rv.campus;
      exist.missing = 0;
      const legKey = rv.leg ? `${rv.leg.from}>${rv.leg.to}` : '';
      const switched = rv.taskId !== exist.taskId || legKey !== exist.legKey;
      if (switched) exist.switches++;
      exist.legKey = legKey;
      if (route) {
        // 同一路段保留显示弧长；换任务/抢占时利用包含当前位置的新路接续。
        exist.arcM = exist.route && !switched ? clampArc(route, exist.arcM) : nearestArc(route, exist.x, exist.z);
        exist.targetArcM = targetArc;
      } else {
        exist.arcM = 0;
        exist.targetArcM = 0;
      }
      exist.route = route;
      exist.targetX = target[0];
      exist.targetZ = target[1];
      exist.desiredYaw = yaw ?? exist.desiredYaw;
      exist.status = rv.status;
      exist.progress = clamp01(rv.progress);
      exist.remainS = Math.max(0, num(rv.remainS, 0));
      exist.doneCount = num(rv.doneCount, 0);
      exist.taskId = rv.taskId ?? null;
      exist.taskLabel = rv.taskLabel ?? null;
      exist.taskLevel = rv.taskLevel ?? null;
      exist.node = rv.node ?? '';
    }

    // 缺席容忍：调度台切犬数时会短暂少一台，别立刻删掉再重建（会瞬移）
    for (const [id, e] of this.entries) {
      if (seen.has(id)) continue;
      e.missing++;
      if (e.missing > this.opts.absentGrace) this.entries.delete(id);
    }
  }

  /** 推进一步，返回全部犬的位姿（按 robotId 升序） */
  step(dt: number): FollowPose[] {
    const d = this.running && Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.5) : 0;
    const out: FollowPose[] = [];
    for (const e of [...this.entries.values()].sort((a, b) => a.robotId - b.robotId)) {
      const oldX = num(e.x, 0);
      const oldZ = num(e.z, 0);
      if (e.route) {
        if (d > 0) {
          const delta = e.targetArcM - e.arcM;
          const alpha = 1 - Math.exp(-d / Math.max(0.02, this.opts.smoothS));
          const cap = Math.max(0, this.opts.cruiseMps) * this.speed * d;
          const step = Math.max(-cap, Math.min(cap, delta * alpha));
          e.arcM = clampArc(e.route, e.arcM + step);
        }
        // 无论前进、后退还是拐弯，显示坐标都只由当前折线弧长决定。
        [e.x, e.z] = pointAt(e.route, e.arcM);
      } else {
        // 服务/待命没有路段，直接固定在快照任务点/当前点。
        e.x = num(e.targetX, 0);
        e.z = num(e.targetZ, 0);
      }
      // 兜底：任何脏数据都不许把坐标写成 NaN
      if (!Number.isFinite(e.x)) e.x = num(e.targetX, 0);
      if (!Number.isFinite(e.z)) e.z = num(e.targetZ, 0);

      const moveLen = Math.hypot(e.x - oldX, e.z - oldZ);
      let desired = e.route ? yawAt(e.route, e.arcM) : e.desiredYaw;
      if (desired === null || !Number.isFinite(desired)) {
        desired = moveLen > 1e-4 ? Math.atan2(e.x - oldX, e.z - oldZ) : e.yaw;
      }
      e.yaw = d > 0 ? turnToward(num(e.yaw, 0), num(desired, 0), 1 - Math.exp(-d / Math.max(0.02, this.opts.yawSmoothS))) : num(e.yaw, 0);
      e.speed = (e.status === 'travel' || e.status === 'returning') && this.running ? Math.max(0, this.opts.cruiseMps) * this.speed : 0;

      out.push({
        robotId: e.robotId,
        campus: e.campus,
        x: e.x,
        z: e.z,
        yaw: e.yaw,
        speedMps: e.speed,
        status: e.status,
        progress: e.progress,
        remainS: e.remainS,
        doneCount: e.doneCount,
        taskId: e.taskId,
        taskLabel: e.taskLabel,
        taskLevel: e.taskLevel,
        node: e.node,
        target: [e.targetX, e.targetZ],
        switches: e.switches,
        spawned: e.spawned,
      });
      e.spawned = false;
    }
    return out;
  }

  reset(): void {
    this.entries.clear();
    this.lastTS = null;
    this.lastSeq = -1;
  }

  private targetOf(rv: RobotView): [number, number] {
    const pos = rv.pos;
    if (Array.isArray(pos) && Number.isFinite(pos[0]) && Number.isFinite(pos[1])) {
      return [pos[0], pos[1]];
    }
    // 老快照/异常数据兜底：路段末端
    const path = rv.leg?.path;
    const last = path && path.length > 0 ? path[path.length - 1] : null;
    if (last) return [num(last[0], 0), num(last[1], 0)];
    return [0, 0];
  }
}
