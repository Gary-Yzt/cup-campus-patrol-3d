/**
 * 多机协同：冲突检测 + 让行 / 横移避让
 *
 * 设计口径（本人 2026-10-29 定）：
 *   1. 共线冲突 → **只动画面不动时刻表**：标号大的犬平滑滑到标号小的犬右侧，
 *      直到两犬不再重叠；对向相遇时两犬各靠右一半（靠右通行）。
 *   2. 十字交叉 → **按交通规则让行**：直行 > 左转 > 右转，同级标号小的优先；
 *      右转让行 = 在被冲突的那条腿上停住 stayS 秒（写进时刻表，画面与数字一致）。
 *   3. 路宽不够横移时退化为让行（1.8 m 小径上两只狗各让 1.2 m 会站到草坪上）。
 *
 * 为什么让行要写时刻表、横移只动画面：
 *   - 位置 = 时刻表的解析函数（playerPose）。横移是垂直于行进的偏移，不改变「沿路走了多远」，
 *     所以时刻表不动也不会与画面打架。
 *   - 让行是「停在路上等」，沿路距离被冻结了；若只冻画面，狗恢复时会瞬移补上这段距离。
 *     写进时刻表则画面与数字天然一致，代价只是该犬 durationS 增加几秒。
 *   - 离线算例是一校区一犬，没有同校双犬 → 本模块对 1182.5 / 1141.4 / 790.0 零影响。
 *
 * 全部为纯函数：无随机数、不读系统时间，同输入同输出（可断言、可复现）。
 */

import type { RoadSeg, RobotRoute, RouteLeg } from './types';

export interface TeamParams {
  /** 判定半径：两犬中心距小于它即视为冲突（m） */
  radiusM: number;
  /** 消解后要保证的可视间距（m） */
  safeGapM: number;
  /** 采样步长（s） */
  sampleStepS: number;
  /** 单次让行上限（s） */
  maxHoldS: number;
  /** 让行增量（s） */
  holdStepS: number;
  /** 横移滑入 / 滑出时长（s） */
  fadeS: number;
  /** 距路缘保留的余量（m） */
  roadClearanceM: number;
}

export const TEAM_DEFAULTS: TeamParams = {
  /** 犬体宽约 0.5 m，加 1.1 m 安全间隙 → 中心距 1.6 m 视为将撞 */
  radiusM: 1.6,
  /** 消解后要保证的中心距 */
  safeGapM: 1.6,
  sampleStepS: 0.5,
  maxHoldS: 30,
  holdStepS: 0.5,
  fadeS: 0.5,
  /** 距路缘保留的余量：3 m 步行道允许单侧让 1.05 m */
  roadClearanceM: 0.45,
};

/** 冲突类型 */
export type ConflictKind =
  /** 对向相遇（两条线反向） */
  | 'opposing'
  /** 同向 / 一方停车作业、另一方经过 */
  | 'overtake'
  /** 十字交叉（行进方向夹角 > 40°） */
  | 'junction';

export interface TeamConflict {
  a: number;
  b: number;
  kind: ConflictKind;
  /** 冲突窗口（距离 < radius 的首末采样时刻） */
  tStartS: number;
  tEndS: number;
  /** 窗口内最小中心距 */
  minDistM: number;
  /** 最小距离发生的时刻 */
  atS: number;
}

/** 横移避让（只影响渲染，不改时刻表） */
export interface TeamSidestep {
  robotId: number;
  fromS: number;
  toS: number;
  /**
   * 沿行进方向右向量平移的距离（m）。正 = 右侧，负 = 左侧
   * （转弯处右侧恰好朝向对方时翻到左侧，保证横移真的拉开间距）。
   */
  lateralM: number;
  /** 与谁冲突 */
  peerId: number;
  /**
   * 该处路面宽度放不下这次横移，实际会踏到路肩/草坪上。
   * 只影响面板提示，不改变横移量——狗本来就能踩草地上错车，
   * 比「等十几秒」更自然，也不会把时刻表拖长。
   */
  offRoad?: boolean;
}

/** 让行（写进时刻表：某条腿上停 stayS 秒） */
export interface TeamYield {
  robotId: number;
  peerId: number;
  kind: 'junction' | 'narrow';
  /** 让行发生的仿真时刻（含此前让行的累计） */
  atS: number;
  stayS: number;
  /** 规则说明，直接给面板/报告用 */
  reason: string;
}

export interface TeamResolution {
  /** 已把让行写进时刻表的路线副本（横移不在其中） */
  routes: RobotRoute[];
  sidesteps: TeamSidestep[];
  yields: TeamYield[];
  /** 消解前的冲突 */
  conflictsBefore: TeamConflict[];
  /** 消解后时刻表层面仍存在的冲突（共线冲突会留在这里，靠横移在画面上错开） */
  conflictsAfter: TeamConflict[];
  /** 含横移的最小可视间距（m） */
  minGapM: number;
  /** 仅时刻表的最小间距（m） */
  minGapRawM: number;
}

interface Pose {
  x: number;
  z: number;
  /** 单位行进方向（静止时为最后一次行进方向） */
  hx: number;
  hz: number;
  moving: boolean;
  phase: 'standby' | 'patrol' | 'return' | 'done';
}

/* ────────────────────────── 等效代价折算（口径 ②） ────────────────────────── */

/**
 * 两种避让的代价性质不同，直接比较会偏袒横移（本人 2026-10-31 拍板口径 ②）：
 *   - 让行 = 停在路上等，**真实秒数**已写进时刻表，进 durationS；
 *   - 横移 = 边跑边滑，**不占时长**，账面上永远是 0 s。
 * 若只看 durationS，算法会系统性地偏好「多滑几次」的方案，哪怕它把狗挤到路肩上。
 *
 * 所以给横移补一个**等效代价**：折算成秒数，只在评分/对比时使用，
 * **绝不改动 makespan**（makespan 必须是物理真实时间，报告里两列并列）。
 *
 * 系数取值理由（经验值，报告里明写来源）：
 *   - 每米横移 0.45 s：1.6 m 让位 ≈ 0.72 s，相当于一次「减速—侧移—回正」的通过损耗；
 *   - 每次踏出路面 +0.6 s：路肩/草坪不是铺装，存在打滑与磕碰风险，额外计一笔。
 * 敏感性：系数在 0.3~0.9 区间内不改变本项目任一算例的方案排序（测试里锁定）。
 */
export interface EffortParams {
  /** 每米横移折算秒数 */
  sidestepSPerM: number;
  /** 每次踏出路面（路肩/草坪）额外折算秒数 */
  offRoadSPerSidestep: number;
}

export const EFFORT_DEFAULTS: EffortParams = {
  sidestepSPerM: 0.45,
  offRoadSPerSidestep: 0.6,
};

export interface RobotEffort {
  robotId: number;
  /** 时刻表时长（已含让行） */
  durationS: number;
  /** 该犬横移总米数 */
  lateralM: number;
  /** 横移折算秒数（含踏路肩附加） */
  sidestepS: number;
  /** 踏出路面的次数 */
  offRoadCount: number;
  /** 让行秒数（已在 durationS 内，单列备查） */
  yieldS: number;
  /** 等效时长 = durationS + sidestepS（仅用于评分与对比） */
  effectiveS: number;
}

export interface TeamEffort {
  robots: RobotEffort[];
  /** 真实 makespan = max(durationS) */
  maxDurationS: number;
  /** 等效 makespan = max(effectiveS)，≥ maxDurationS */
  maxEffectiveS: number;
  /** 全队横移折算合计 */
  totalSidestepS: number;
  /** 折算参数（面板与报告引用同一份） */
  params: EffortParams;
}

/**
 * 把一次冲突消解结果折算成「等效代价」。
 *
 * 让行已由 applyHold 写进 durationS，因此不重复计；
 * 只把横移（含踏路肩）折算后叠加。
 */
export function teamEffort(
  routes: RobotRoute[],
  sidesteps: TeamSidestep[],
  yields: TeamYield[],
  params: EffortParams = EFFORT_DEFAULTS,
): TeamEffort {
  const robots: RobotEffort[] = routes.map((r) => {
    const own = sidesteps.filter((s) => s.robotId === r.robotId);
    const lateralM = own.reduce((a, s) => a + Math.abs(s.lateralM), 0);
    const offRoadCount = own.filter((s) => s.offRoad).length;
    const sidestepS = lateralM * params.sidestepSPerM + offRoadCount * params.offRoadSPerSidestep;
    const yieldS = yields.filter((y) => y.robotId === r.robotId).reduce((a, y) => a + y.stayS, 0);
    return {
      robotId: r.robotId,
      durationS: r.durationS,
      lateralM,
      sidestepS,
      offRoadCount,
      yieldS,
      effectiveS: r.durationS + sidestepS,
    };
  });

  return {
    robots,
    maxDurationS: routes.reduce((a, r) => Math.max(a, r.durationS), 0),
    maxEffectiveS: robots.reduce((a, r) => Math.max(a, r.effectiveS), 0),
    totalSidestepS: robots.reduce((a, r) => a + r.sidestepS, 0),
    params,
  };
}


const EPS = 1e-9;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 折线上按弧长取点，同时给出该处切向 */
function pointAt(line: [number, number][], dist: number): { x: number; z: number; hx: number; hz: number } {
  if (line.length === 0) return { x: 0, z: 0, hx: 0, hz: 1 };
  if (line.length === 1) return { x: line[0][0], z: line[0][1], hx: 0, hz: 1 };
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const seg = Math.hypot(dx, dz);
    if (seg < EPS) continue;
    if (acc + seg >= dist || i === line.length - 2) {
      const u = clamp((dist - acc) / seg, 0, 1);
      return { x: ax + dx * u, z: az + dz * u, hx: dx / seg, hz: dz / seg };
    }
    acc += seg;
  }
  const [x, z] = line[line.length - 1];
  return { x, z, hx: 0, hz: 1 };
}

/** 一段腿的行驶分解：先开 driveBefore，停 stayS，再开后半段 */
function legTiming(leg: RouteLeg, v: number) {
  const holdS = leg.holdS ?? 0;
  const holdAtM = leg.holdAtM ?? 0;
  const before = holdAtM / v;
  return { holdS, holdAtM, before, total: before + holdS + Math.max(0, leg.length - holdAtM) / v };
}

/**
 * 路线在仿真时刻 t 的位置。
 * 支持腿上「行驶 → 停车让行 → 继续行驶」的三段式（让行写进时刻表的模型基础）。
 */
export function poseAt(route: RobotRoute, t: number, v: number): Pose {
  const depot = route.path[0] ?? [0, 0];
  const still = (hx = 0, hz = 1): Pose => ({ x: depot[0], z: depot[1], hx, hz, moving: false, phase: 'standby' });

  if (route.stops.length === 0) return still();
  if (t >= route.durationS) {
    const entry = route.returnLeg;
    if (!entry) return { ...still(), phase: 'done' };
    const { holdS, holdAtM, before } = legTiming(entry, v);
    const elapsed = t - route.durationS;
    let d: number;
    let moving = true;
    if (elapsed <= before) d = elapsed * v;
    else if (elapsed <= before + holdS) {
      d = holdAtM;
      moving = false;
    } else d = holdAtM + (elapsed - before - holdS) * v;
    const p = pointAt(entry.line, clamp(d, 0, entry.length));
    return { ...p, moving, phase: elapsed >= before + holdS + (entry.length - holdAtM) / v ? 'done' : 'return' };
  }

  let legStart = 0;
  for (let i = 0; i < route.stops.length; i++) {
    const stop = route.stops[i];
    const leg = route.legs[i];
    if (t < stop.arriveS) {
      if (!leg) break;
      const { holdS, holdAtM, before } = legTiming(leg, v);
      const elapsed = t - legStart;
      let d: number;
      let moving = true;
      if (elapsed <= before) d = elapsed * v;
      else if (elapsed <= before + holdS) {
        d = holdAtM;
        moving = false;
      } else d = holdAtM + (elapsed - before - holdS) * v;
      const p = pointAt(leg.line, clamp(d, 0, leg.length));
      return { ...p, moving, phase: 'patrol' };
    }
    if (t < stop.leaveS) {
      const [x, z] = stop.point.displayPos;
      const h = leg ? pointAt(leg.line, leg.length) : { hx: 0, hz: 1 };
      return { x, z, hx: h.hx, hz: h.hz, moving: false, phase: 'patrol' };
    }
    legStart = stop.leaveS;
  }

  const last = route.stops[route.stops.length - 1];
  const [x, z] = last.point.displayPos;
  return { x, z, hx: 0, hz: 1, moving: false, phase: 'patrol' };
}

/** 取 t 附近的行进方向（静止时向前后各探 1.5 s，实在没有则用后一段腿的切向） */
function headingNear(route: RobotRoute, t: number, v: number): { hx: number; hz: number } {
  for (const dt of [0, -1.5, 1.5, -3, 3]) {
    const p = poseAt(route, Math.max(0, t + dt), v);
    if (p.moving) return { hx: p.hx, hz: p.hz };
  }
  const p = poseAt(route, Math.max(0, t), v);
  return { hx: p.hx, hz: p.hz };
}

/** 转向判定：直行 / 左转 / 右转（坐标为 x 东、z 南，cross < 0 为左转） */
export function turnKindAt(route: RobotRoute, t: number, v: number): 'straight' | 'left' | 'right' {
  const h0 = headingNear(route, t - 2.5, v);
  const h1 = headingNear(route, t + 2.5, v);
  const cross = h0.hx * h1.hz - h0.hz * h1.hx;
  if (Math.abs(cross) < 0.35) return 'straight';
  return cross < 0 ? 'left' : 'right';
}

/** 右向量：面向 (hx,hz) 时的右手方向（x 东 z 南 → 面朝 +z 时右侧为 -x） */
function rightOf(hx: number, hz: number): [number, number] {
  return [-hz, hx];
}

function routeEnd(route: RobotRoute): number {
  return route.durationS + route.returnTravelS + (route.returnLeg?.holdS ?? 0);
}

/** 同校区两两采样检测冲突 */
export function detectConflicts(
  routes: RobotRoute[],
  v: number,
  params: TeamParams = TEAM_DEFAULTS,
  sidesteps: TeamSidestep[] = [],
): TeamConflict[] {
  const out: TeamConflict[] = [];
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      const ra = routes[i];
      const rb = routes[j];
      if (ra.campus !== rb.campus) continue;
      const end = Math.min(routeEnd(ra), routeEnd(rb));
      let open: { t0: number; minD: number; at: number; kind: ConflictKind } | null = null;
      for (let t = 0; t <= end + EPS; t += params.sampleStepS) {
        const pa = poseAt(ra, t, v);
        const pb = poseAt(rb, t, v);
        // 传入横移时按「可视位置」判定：这样残余名副其实是「真的还会撞」
        const oa = sidesteps.length ? sidestepOffsetAt(sidesteps, ra.robotId, t, params.fadeS) : 0;
        const ob = sidesteps.length ? sidestepOffsetAt(sidesteps, rb.robotId, t, params.fadeS) : 0;
        let ax = pa.x;
        let az = pa.z;
        let bx = pb.x;
        let bz = pb.z;
        if (oa !== 0) {
          const [rx, rz] = rightOf(pa.hx, pa.hz);
          ax += rx * oa;
          az += rz * oa;
        }
        if (ob !== 0) {
          const [rx, rz] = rightOf(pb.hx, pb.hz);
          bx += rx * ob;
          bz += rz * ob;
        }
        const d = Math.hypot(ax - bx, az - bz);
        if (d < params.radiusM) {
          const dot = pa.hx * pb.hx + pa.hz * pb.hz;
          const angle = Math.abs(dot) > 1 ? 0 : Math.acos(clamp(dot, -1, 1));
          const kind: ConflictKind = pa.moving && pb.moving && angle > 0.7 ? 'junction' : dot < -0.5 ? 'opposing' : 'overtake';
          if (!open) open = { t0: t, minD: d, at: t, kind };
          else if (d < open.minD) {
            open.minD = d;
            open.at = t;
            // 最小距离处的类型更可信（刚进入半径时往往还是转弯前的直行）
            open.kind = kind;
          }
        } else if (open) {
          out.push({ a: ra.robotId, b: rb.robotId, kind: open.kind, tStartS: open.t0, tEndS: t, minDistM: open.minD, atS: open.at });
          open = null;
        }
      }
      if (open) {
        out.push({ a: ra.robotId, b: rb.robotId, kind: open.kind, tStartS: open.t0, tEndS: end, minDistM: open.minD, atS: open.at });
      }
    }
  }
  return out.sort((x, y) => x.tStartS - y.tStartS);
}

function pairKey(c: TeamConflict): string {
  return `${Math.min(c.a, c.b)}-${Math.max(c.a, c.b)}`;
}

function cloneRoute(r: RobotRoute): RobotRoute {
  return {
    ...r,
    stops: r.stops.map((s) => ({ ...s })),
    legs: r.legs.map((l) => ({ ...l })),
    returnLeg: r.returnLeg ? { ...r.returnLeg } : null,
    path: r.path,
  };
}

function shiftStops(route: RobotRoute, fromIndex: number, deltaS: number) {
  for (let i = fromIndex; i < route.stops.length; i++) {
    const s = route.stops[i];
    s.arriveS += deltaS;
    s.startS += deltaS;
    s.leaveS += deltaS;
  }
}

/**
 * 在仿真时刻 t 让该犬停 stayS 秒（写进时刻表）。
 * 落点按当时所处阶段选：
 *   出库 / 站间腿 → 该腿距当前位置前 1 m 处停车；
 *   站内作业 → 延长该站停留；
 *   返程腿 → 返程腿上停车（只影响动画，不影响 makespan）。
 */
export function applyHold(
  route: RobotRoute,
  t: number,
  stayS: number,
  v: number,
  mode: 'position' | 'leg-start' = 'position',
): boolean {
  if (stayS <= 0 || route.stops.length === 0) return false;
  const anchorOf = (leg: RouteLeg, elapsed: number) =>
    mode === 'leg-start' ? 0 : clamp(elapsed * v - 1.0, 0, Math.max(0, leg.length * 0.9));
  let legStart = 0;
  for (let i = 0; i < route.stops.length; i++) {
    const stop = route.stops[i];
    const leg = route.legs[i];
    if (t < stop.arriveS && leg) {
      const d = anchorOf(leg, t - legStart);
      leg.holdAtM = d;
      leg.holdS = (leg.holdS ?? 0) + stayS;
      shiftStops(route, i, stayS);
      route.durationS += stayS;
      return true;
    }
    if (t < stop.leaveS) {
      stop.leaveS += stayS;
      shiftStops(route, i + 1, stayS);
      route.durationS += stayS;
      return true;
    }
    legStart = stop.leaveS;
  }
  const entry = route.returnLeg;
  if (!entry) return false;
  entry.holdAtM = anchorOf(entry, t - route.durationS);
  entry.holdS = (entry.holdS ?? 0) + stayS;
  return true;
}

const PRIORITY: Record<'straight' | 'left' | 'right', number> = { straight: 0, left: 1, right: 2 };

/** 十字交叉：优先级低的让行；同级标号大的让行 */
function pickJunctionYielder(c: TeamConflict, routes: RobotRoute[], v: number): { id: number; other: number; reason: string } {
  const ra = routes.find((r) => r.robotId === c.a)!;
  const rb = routes.find((r) => r.robotId === c.b)!;
  const ta = turnKindAt(ra, c.atS, v);
  const tb = turnKindAt(rb, c.atS, v);
  const pa = PRIORITY[ta];
  const pb = PRIORITY[tb];
  const zh = { straight: '直行', left: '左转', right: '右转' } as const;
  if (pa !== pb) {
    const loser = pa > pb ? c.a : c.b;
    const other = loser === c.a ? c.b : c.a;
    const lt = loser === c.a ? ta : tb;
    const ot = loser === c.a ? tb : ta;
    return { id: loser, other, reason: `${zh[lt]}让${zh[ot]}（直行 > 左转 > 右转）` };
  }
  const loser = Math.max(c.a, c.b);
  const other = Math.min(c.a, c.b);
  return { id: loser, other, reason: `同向级别（${zh[ta]} vs ${zh[tb]}），标号大的 #${loser} 让行` };
}

/** 实际路宽 → 允许的横移上限 */
export function lateralLimitM(roads: RoadSeg[] | undefined, x: number, z: number, clearance: number): number {
  if (!roads || roads.length === 0) return 0;
  let best = Infinity;
  let width = 0;
  for (const r of roads) {
    for (let i = 0; i < r.line.length - 1; i++) {
      const [ax, az] = r.line[i];
      const [bx, bz] = r.line[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const L2 = dx * dx + dz * dz;
      const t = L2 < EPS ? 0 : clamp(((x - ax) * dx + (z - az) * dz) / L2, 0, 1);
      const d = Math.hypot(x - (ax + t * dx), z - (az + t * dz));
      if (d < best) {
        best = d;
        width = r.width && r.width > 0.5 ? r.width : 3;
      }
    }
  }
  if (best > 12) return 0;
  return Math.max(0, width / 2 - clearance);
}

/** 横移在 t 时刻的实际偏移（含 0.5 s 滑入滑出，渲染与断言共用同一曲线） */
export function sidestepOffsetAt(sidesteps: TeamSidestep[], robotId: number, t: number, fadeS: number): number {
  let sum = 0;
  for (const s of sidesteps) {
    if (s.robotId !== robotId) continue;
    if (t <= s.fromS || t >= s.toS) continue;
    const rampIn = clamp((t - s.fromS) / Math.max(fadeS, 0.05), 0, 1);
    const rampOut = clamp((s.toS - t) / Math.max(fadeS, 0.05), 0, 1);
    const k = Math.min(rampIn, rampOut);
    // smoothstep：起步和收尾都不生硬
    sum += s.lateralM * k * k * (3 - 2 * k);
  }
  return sum;
}

/** 带横移的位置（渲染层用的合成位姿） */
export function poseWithSidestep(
  route: RobotRoute,
  t: number,
  v: number,
  sidesteps: TeamSidestep[],
  fadeS: number,
): { x: number; z: number } {
  const p = poseAt(route, t, v);
  const off = sidestepOffsetAt(sidesteps, route.robotId, t, fadeS);
  if (Math.abs(off) < 1e-6) return { x: p.x, z: p.z };
  const [rx, rz] = rightOf(p.hx, p.hz);
  return { x: p.x + rx * off, z: p.z + rz * off };
}

/** 采样一组路线的最小可视间距（含横移） */
export function minGap(
  routes: RobotRoute[],
  v: number,
  params: TeamParams = TEAM_DEFAULTS,
  sidesteps: TeamSidestep[] = [],
): { gapM: number; pair: [number, number] | null; atS: number } {
  let best = Infinity;
  let pair: [number, number] | null = null;
  let atS = 0;
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      const ra = routes[i];
      const rb = routes[j];
      if (ra.campus !== rb.campus) continue;
      const end = Math.min(routeEnd(ra), routeEnd(rb));
      for (let t = 0; t <= end + EPS; t += params.sampleStepS) {
        const pa = poseWithSidestep(ra, t, v, sidesteps, params.fadeS);
        const pb = poseWithSidestep(rb, t, v, sidesteps, params.fadeS);
        const d = Math.hypot(pa.x - pb.x, pa.z - pb.z);
        if (d < best) {
          best = d;
          pair = [ra.robotId, rb.robotId];
          atS = t;
        }
      }
    }
  }
  // 没有同校双犬（如 K=3 一校区一犬）时返回 Infinity，面板显示「—」
  return { gapM: best, pair, atS };
}

/** 该对犬在给定时刻附近是否仍有冲突（用于让行收敛判定，避免被远处另一处冲突拖住） */
function conflictNear(
  routes: RobotRoute[],
  v: number,
  params: TeamParams,
  key: string,
  atS: number,
  windowS = 2.0,
): boolean {
  return detectConflicts(routes, v, params).some(
    (c) => pairKey(c) === key && c.atS >= atS - windowS && c.atS <= atS + windowS,
  );
}

/**
 * 冲突消解主流程
 *
 * A. 交叉冲突：按交通规则挑出应让行的一方，**闭式解**给一个停等时长（≈ safeGap / v），
 *    再以 0.5 s 为步长校准，直到该时刻附近不再判为交叉冲突。
 *    这样做是因为「把让行当成 1.5 s 一档往上加」会一路加到 30 s 上界——远处的另一处冲突
 *    会让判定永远为真（早期版本的坑）。
 * B. 共线冲突：只记横移窗口，不动时刻表。路太窄放不下横移时退化为让行。
 */
export function resolveTeam(
  routes: RobotRoute[],
  v: number,
  roads: RoadSeg[] | undefined,
  params: TeamParams = TEAM_DEFAULTS,
): TeamResolution {
  const conflictsBefore = detectConflicts(routes, v, params);
  const work = routes.map(cloneRoute);
  const sidesteps: TeamSidestep[] = [];
  const yields: TeamYield[] = [];

  // ---------- A. 交叉冲突：让行 ----------
  const junctionHandled = new Set<string>();
  for (const c of conflictsBefore) {
    if (c.kind !== 'junction') continue;
    const key = pairKey(c);
    if (junctionHandled.has(key)) continue;
    junctionHandled.add(key);

    const pick = pickJunctionYielder(c, work, v);
    const route = work.find((r) => r.robotId === pick.id);
    if (!route) continue;
    // 闭式初值：等对方走过路口再过（safeGap / v ≈ 1.3 s），再校准
    let stay = 0;
    const base = Math.min(params.maxHoldS, params.safeGapM / v + 0.5);
    if (applyHold(route, c.atS, base, v)) stay += base;
    for (let k = 0; k < 6 && conflictNear(work, v, params, key, c.atS + stay, 3); k++) {
      if (!applyHold(route, c.atS, params.holdStepS, v)) break;
      stay += params.holdStepS;
    }
    if (stay > 0) {
      yields.push({ robotId: pick.id, peerId: pick.other, kind: 'junction', atS: c.atS, stayS: stay, reason: pick.reason });
    }
  }

  // ---------- B. 共线冲突：横移（路窄则让行） ----------
  const afterA = detectConflicts(work, v, params);
  for (const c of afterA) {
    if (c.kind === 'junction') continue; // 极少见：交给残余报告，面板会提示
    const key = pairKey(c);
    if (sidesteps.some((s) => `${Math.min(s.robotId, s.peerId)}-${Math.max(s.robotId, s.peerId)}` === key)) continue;

    const ra = work.find((r) => r.robotId === c.a)!;
    const rb = work.find((r) => r.robotId === c.b)!;
    const pa = poseAt(ra, c.atS, v);
    const pb = poseAt(rb, c.atS, v);
    const movers: Array<{ id: number; pose: Pose; peer: number }> = [];
    if (pa.moving) movers.push({ id: c.a, pose: pa, peer: c.b });
    if (pb.moving) movers.push({ id: c.b, pose: pb, peer: c.a });
    // 对向相遇：两犬各靠右一半（靠右通行）；同向 / 一方停车作业：行进方独自让开
    const opposing = c.kind === 'opposing' && movers.length === 2;
    const donors = opposing
      ? movers
      : movers.length > 0
        ? [movers.reduce((x, y) => (x.id > y.id ? x : y))]
        : [];
    const share = opposing ? params.safeGapM / 2 : params.safeGapM;

    // 两犬都停着（极少见）：没有「行进方」，只能让标号大的一方原地多等一会儿
    if (donors.length === 0) {
      const loser = Math.max(c.a, c.b);
      const route = work.find((r) => r.robotId === loser);
      if (!route) continue;
      let stay = 0;
      const base = Math.min(params.maxHoldS, params.safeGapM / v + 0.5);
      if (applyHold(route, c.atS, base, v)) stay += base;
      for (let k = 0; k < 8 && conflictNear(work, v, params, key, c.atS + stay, 4); k++) {
        if (!applyHold(route, c.atS, params.holdStepS, v)) break;
        stay += params.holdStepS;
      }
      if (stay > 0) {
        yields.push({
          robotId: loser,
          peerId: loser === c.a ? c.b : c.a,
          kind: 'narrow',
          atS: c.atS,
          stayS: stay,
          reason: '两犬都在停车作业，标号大的延后离开',
        });
      }
      continue;
    }

    // 横移一律执行：路面放不下就踏到路肩上，只打标记、不拖时刻表
    for (const d of donors) {
      const limit = lateralLimitM(roads, d.pose.x, d.pose.z, params.roadClearanceM);
      const peerPose = d.id === c.a ? pb : pa;
      // 横移方向取「行进方向右侧」，但必须真的远离对方：
      // 转弯处右侧可能恰好朝向对方（折线化后路口更贴近真实几何，会踩中），
      // 此时翻到左侧；两侧都不远离时取间距更大的一侧。
      const rx = -d.pose.hz;
      const rz = d.pose.hx;
      const lateral = Math.min(share, params.safeGapM);
      const dRight = Math.hypot(d.pose.x + rx * lateral - peerPose.x, d.pose.z + rz * lateral - peerPose.z);
      const dLeft = Math.hypot(d.pose.x - rx * lateral - peerPose.x, d.pose.z - rz * lateral - peerPose.z);
      const sign = dRight >= dLeft ? 1 : -1;
      sidesteps.push({
        robotId: d.id,
        peerId: d.peer,
        fromS: Math.max(0, c.tStartS - params.fadeS),
        toS: c.tEndS + params.fadeS,
        lateralM: lateral * sign,
        offRoad: limit < share - 0.15,
      });
    }
  }

  // 残余冲突按「含横移的可视位置」判定：为 0 才算真的让开了
  const conflictsAfter = detectConflicts(work, v, params, sidesteps);
  const gap = minGap(work, v, params, sidesteps);
  const raw = minGap(work, v, params, []);
  return {
    routes: work,
    sidesteps,
    yields,
    conflictsBefore,
    conflictsAfter,
    minGapM: gap.gapM,
    minGapRawM: raw.gapM,
  };
}
