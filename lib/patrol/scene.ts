/**
 * 场景层：渲染器 / 相机 / 灯光 / 图层装配 / 机器人巡游回放 / HUD 状态回调
 *
 * 回放模型：全局仿真时间 t（秒）按 speedMultiplier 推进；
 * 每台犬沿 route.legs 顺序行驶，到站后等待时间窗开启再巡检 serviceTimeS。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { loadPatrolDataset, type PatrolDataset } from './data';
import { createBuildingMeshes, createBuildingOutlines } from './buildings';
import { createRoadLines, createRoadMeshes, createPavedMeshes, loadAsphaltTexture } from './roads';
import { collectPavingPlan } from './paving';
import { createPavingPatchMeshes } from './paving-mesh';
import {
  createVenueMeshes,
  createExplicitTrees,
  createTreesFromPolygons,
  createCourtyardPaving,
  createSimpleFields,
} from './venues';
import { loadBuildingMaterials } from './materials';
import { loadTexturedVenues } from './venue-textures';
import { createGround, createCampusLabels } from './grounds';
import { createRobot, loadRobotTemplate, ROBOT_COLORS, type RobotRig } from './robot';
import { createBuildingLabelLayer, type ExtraLabel } from './labels';
import { parseTierOverride, type QualityTier } from './quality';

export { parseTierOverride, type QualityTier } from './quality';
import { shortestPath, solvePatrol } from './routes';
import {
  ASTAR_DEFAULT_WEIGHTS,
  AStarPlanner,
  pickDemoRiskEdgesByCampus,
  type AStarResult,
  type CostBreakdown,
  type PathFinder,
} from './astar';
import { edgeKey, type ObstacleView } from './obstacles';
import { nodeCoords } from './router';
import { resolveTeam, sidestepOffsetAt, teamEffort, type TeamEffort, type TeamResolution } from './team';
import { buildAgents, initialSelection, resolvePatrolPoints, selectionQuota, trimSelection } from './catalog';
import { buildPointIndex, type PointMeta } from './point-index';
import type { ChainHashMap } from './hash-table';
import { pathTube, resamplePath } from './geometry';
import { OpsFollower, type FollowPose, type OpsFollowMeta } from './ops-follow';
import type { OpsSnapshot } from './queue';
import {
  buildStudentPlan,
  buildStudentWalkNetwork,
  studentCountOf,
  type StudentDensity,
  type StudentWalkNetwork,
} from './students';
import { StudentLayer, loadStudentTemplates, type StudentTemplates } from './students-view';
import type {
  CampusGraph,
  CampusKey,
  GraphEdge,
  RouteLeg,
  RobotRoute,
  SolveResult,
  PatrolSelectablePoint,
} from './types';

export type RobotStatus = 'standby' | 'idle' | 'travel' | 'wait' | 'service' | 'yield' | 'return' | 'done';

export interface RobotHudState {
  robotId: number;
  campus: CampusKey;
  campusName: string;
  color: string;
  status: RobotStatus;
  /** 当前所在/前往的巡检点名 */
  target: string | null;
  /** 巡检完成度 0..1（返程期间恒为 1） */
  progress: number;
  /** 返程完成度 0..1 */
  returnProgress: number;
  /** 本犬已行驶距离（m） */
  traveledM: number;
  /** 已完成站数 / 总站数 */
  stopsDone: number;
  stopsTotal: number;
  /** 位置文案：起点 / 行驶中·校区→点 / 点·检查中 / 返回起点 / 已归位 */
  positionLabel: string;
  /** 固定巡航速度（m/s） */
  speedMps: number;
  /** 正在路口让行 */
  yielding: boolean;
  /** 当前横移量（米，右为正；0 = 在路线中心线上） */
  lateralM: number;
  /** 协同备注：让行原因 / 横移避让对象 */
  teamNote: string | null;
}

/** 主路线规划器：最短路 Dijkstra（默认）/ 综合代价 A* */
export type RoutePlannerMode = 'dijkstra' | 'astar';

/** 一份方案（最短路或 A*）的汇总：去程各腿 + 返程腿 */
export interface RouteCompareSummary {
  /** 全程里程 m（含返程） */
  distanceM: number;
  /** 综合代价（等效米） */
  cost: number;
  /** 转弯次数：左 / 右 / 掉头 */
  turns: { left: number; right: number; uTurn: number };
  /** 机动车道里程 m（road=service） */
  serviceM: number;
  /** 小径里程 m（road=path） */
  pathM: number;
  /** 穿越风险边次数 */
  riskPassed: number;
  /** 巡检完成时刻（makespanS） */
  makespanS: number;
}

/** 最短路 vs 综合代价 A* 对比（PatrolHudState 里的纯 JSON 拷贝） */
export interface RouteCompare {
  dijkstra: RouteCompareSummary;
  astar: RouteCompareSummary;
  /** 风险区处数（模拟施工区选中的边数） */
  riskZoneCount: number;
  /** 去程节点序列与最短路不同的犬数 */
  routeDiffDogs: number;
}

export interface PatrolHudState {
  simTimeS: number;
  makespanS: number;
  /** 全部归位时刻 = max(durationS + returnTravelS)；返程不计入 makespan */
  animationEndS: number;
  playing: boolean;
  /** 是否已点过「启动巡检」（否则所有犬显示未启动） */
  started: boolean;
  speedMultiplier: number;
  k: number;
  feasible: boolean;
  violations: string[];
  hardViolations: string[];
  softViolations: string[];
  /** 已选巡检点数 / 候选总数 */
  selectionCount: number;
  catalogSize: number;
  speedMps: number;
  robots: RobotHudState[];
  /** 多机协同汇总（检测 → 让行 / 横移） */
  team: {
    /** 消解前的冲突数 */
    conflicts: number;
    /** 消解后仍存在的冲突数（应为 0） */
    unresolved: number;
    /** 含横移的最小可视间距（m）；null = 没有同校双犬 */
    minGapM: number | null;
    /** 横移次数 / 其中踏到路肩的次数 */
    sidesteps: number;
    offRoad: number;
    /** 让行次数 / 让行总秒数 */
    yields: number;
    yieldS: number;
    /**
     * 等效代价（口径 ②）：横移折算秒数。
     * effortMaxS = 等效 makespan（= max(durationS + 该犬横移折算)），≥ makespanS；
     * 只在对比方案时使用，真实 makespan 永不被改写。
     */
    effortMaxS: number;
    /** 全队横移折算合计（秒） */
    effortSidestepS: number;
  };
  fps: number;
  hoveredPoint: string | null;
  /** 当前第三人称跟随的犬（null = 上帝视角） */
  followRobotId: number | null;
  /**
   * 是否由调度台接管：true 时犬按 /patrol/ops 的快照行驶，
   * 本地选点/启动失效（UI 需要禁用并说明）。
   */
  opsDriven: boolean;
  /** 调度快照的仿真时刻（秒）与在线犬数；未接管时为 null / 0 */
  opsTimeS: number | null;
  opsRobotCount: number;
  /** 联动时的完整分犬任务队列；本地模式为 null */
  opsSnapshot: OpsSnapshot | null;
  /** 校园人流密度：无 / 低 / 中 / 高 / 极高 */
  studentDensity: StudentDensity;
  /** 当前实际出现在场景里的学生数（模型加载中可能少于目标值） */
  studentCount: number;
  /** 目标人数（按密度算出来的，用于「加载中 x/y」显示） */
  studentTarget: number;
  /** 学生模型是否还在加载 */
  studentLoading: boolean;
  /** 当前主路线规划器 */
  routePlanner: RoutePlannerMode;
  /** 模拟施工区开关 */
  riskDemo: boolean;
  /** 最短路 vs A* 对比汇总（纯 JSON 拷贝，外部改动不污染场景） */
  routeCompare: RouteCompare;
  /** 画质档位与渲染器信息（诊断用） */
  tier: QualityTier;
  /** auto = 自动检测；forced = URL ?tier= 强制 */
  tierSource: 'auto' | 'forced';
  /** 实际 pixelRatio（三档差异之一） */
  pixelRatio: number;
  /** 上一帧的渲染统计（renderer.info，render 之后读取） */
  render: RenderStats;
  renderer: string;
}

export interface PatrolSceneOptions {
  signal?: AbortSignal;
  /** 加载阶段回调（细化加载提示，避免主线程长阻塞被判假死） */
  onProgress?: (stage: string) => void;
  /** 建筑名标签的 DOM 容器（position:absolute; inset:0; pointer-events:none） */
  labelLayer?: HTMLDivElement;
  /** 强制画质档位（一般走 URL ?tier=，此参数供脚本/测试用） */
  tier?: QualityTier;
}

export interface PatrolScene {
  setK(k: number): void;
  setPlaying(p: boolean): void;
  setSpeed(mult: number): void;
  reset(): void;
  /** 启动巡检：时间归零并开始播放 */
  startPatrol(): void;
  /** 结束巡检：停止并收队回出发点 */
  stopPatrol(): void;
  /** 可选点位目录（59 个，一次取，不走 2Hz 快照） */
  getCatalog(): PatrolSelectablePoint[];
  /** 点位直查哈希表（编号 → 元数据，场景自己用的那一张） */
  getPointIndex(): ChainHashMap<string, PointMeta>;
  /** 平滑聚焦到编号对应的巡检点；编号不存在返回 false */
  focusPoint(id: string): boolean;
  /** 当前选中点位 id（与 React 侧对齐） */
  getSelection(): string[];
  /** 改选点位：重解 + 复位 + 重建 */
  setSelection(ids: string[]): void;
  /** 跳到指定仿真时刻（0 ~ animationEndS），用于时间轴与验收 */
  seek(t: number): void;
  /** 第三人称跟随某台犬；传 null 回到上帝视角 */
  followRobot(robotId: number | null): void;
  /** 建筑名标签开关（默认开） */
  setLabelsVisible(visible: boolean): void;
  /** 巡检点标记（立柱+光球+地环）开关，默认开；只标点位，不显示文字 */
  setPatrolMarkersVisible(visible: boolean): void;
  /** 订阅 HUD 快照；返回退订函数。支持多个订阅者（调试句柄不会顶掉界面） */
  onState(cb: (s: PatrolHudState) => void): () => void;
  /**
   * 收下一帧调度快照并切到「跟随调度台」模式：
   * 犬的位置/朝向/状态以快照为准，本地选点与启动不再生效。
   */
  applyOpsSnapshot(snap: OpsSnapshot, meta?: OpsFollowMeta): void;
  /** 调度台失联/关闭：清理联动状态，回到原有本地巡检模式 */
  clearOps(): void;
  /** 校园人流密度：无（默认）/ 低 / 中 / 高 / 极高；首次切换会加载学生模型 */
  setStudentDensity(level: StudentDensity): void;
  /** 切换主路线规划器（最短路 / 综合代价 A*）：变了就重解并复位；ops 接管期间无效 */
  setRoutePlanner(mode: RoutePlannerMode): void;
  /** 模拟施工区开关：变了就重解并复位；ops 接管期间无效 */
  setRiskDemo(on: boolean): void;
  dispose(): void;
}

export interface RenderStats {
  calls: number;
  triangles: number;
  lines: number;
  textures: number;
  geometries: number;
  programs: number;
}

function emptyCompareSummary(): RouteCompareSummary {
  return {
    distanceM: 0,
    cost: 0,
    turns: { left: 0, right: 0, uTurn: 0 },
    serviceM: 0,
    pathM: 0,
    riskPassed: 0,
    makespanS: 0,
  };
}

function emptyRouteCompareState(): RouteCompare {
  return {
    dijkstra: emptyCompareSummary(),
    astar: emptyCompareSummary(),
    riskZoneCount: 0,
    routeDiffDogs: 0,
  };
}

/** HUD 出口用：纯 JSON 深拷贝，外部改动不污染场景内部状态 */
function cloneRouteCompareState(c: RouteCompare): RouteCompare {
  const copySide = (s: RouteCompareSummary): RouteCompareSummary => ({
    distanceM: s.distanceM,
    cost: s.cost,
    turns: { left: s.turns.left, right: s.turns.right, uTurn: s.turns.uTurn },
    serviceM: s.serviceM,
    pathM: s.pathM,
    riskPassed: s.riskPassed,
    makespanS: s.makespanS,
  });
  return {
    dijkstra: copySide(c.dijkstra),
    astar: copySide(c.astar),
    riskZoneCount: c.riskZoneCount,
    routeDiffDogs: c.routeDiffDogs,
  };
}

/** 一条路线去程各腿的起终点（depot→首站、站间…）；不含返程 */
function outboundLegPairs(route: RobotRoute): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  let prev = route.depotNode;
  for (const stop of route.stops) {
    const to = stop.point.graphNode;
    out.push({ from: prev, to });
    prev = to;
  }
  return out;
}

function countRiskEdgeTraversals(nodes: string[], riskEdges: Map<string, number>): number {
  let count = 0;
  for (let i = 0; i + 1 < nodes.length; i++) {
    const v = riskEdges.get(edgeKey(nodes[i], nodes[i + 1]));
    if (typeof v === 'number' && v > 0) count++;
  }
  return count;
}

/** 边的几何折线（有 line 用 line，否则两端点直线；用于模拟施工区标识） */
function edgeGeometryPoints(graph: CampusGraph, e: GraphEdge): [number, number][] {
  if (e.line && e.line.length >= 2) return e.line;
  const byId = nodeCoords(graph);
  const a = byId.get(e.from);
  const b = byId.get(e.to);
  if (!a || !b) return [];
  return [a, b];
}

/** 色带斜接上限：急弯处斜接点最多伸出半宽的多少倍（防止尖端无限拉长） */
const RIBBON_MAX_MITER = 2;

/**
 * 平面折线 → 贴地扁平色带（宽 width，整条落在高度 y，法线统一 +Y）。
 * 沿折线逐点算偏移法线，生成左右两排顶点，相邻两点连成一对三角形。
 * 拐角处不用「每段一个四边形」的拼法，而是把前后两段的法线取角平分线做斜接（miter）：
 * 相邻两段共用同一对左右顶点，拐角既不留缝，也不会出现重叠三角形
 * （半透明材质下，同一 mesh 里重叠的面会叠加两次不透明度，显成深色斑点）。
 * 两道保险，防止路网数据里的碎段让色带翻折出重叠：
 *   1. 离上一个保留点不到半宽的顶点直接去掉（这个宽度下本就看不出它的走向）；
 *   2. 斜接点顺走向伸进相邻段的长度不超过那段的一半，超过就等比缩小偏移
 *      （外沿退化成小切角、拐角处略收窄，但仍共用同一对顶点，不留缝也不重叠）。
 * 折线原地掉头（180°）时角平分线退化，退回平接。
 */
function buildRibbonGeometry(points: [number, number][], width: number, y: number): THREE.BufferGeometry {
  const half = width / 2;
  const pts: [number, number][] = [];
  for (const p of points) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > half) pts.push(p);
  }
  const geo = new THREE.BufferGeometry();
  if (pts.length < 2) {
    // 空几何也带上与正常色带一致的属性和索引，mergeGeometries 才不会因为属性不齐而失败
    geo.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute([], 3));
    geo.setIndex([]);
    return geo;
  }

  // 每段的单位方向、左法线与长度（拐角处要用相邻两段的这些量）
  const segs: Array<{ dx: number; dz: number; nx: number; nz: number; len: number }> = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dz = pts[i + 1][1] - pts[i][1];
    const len = Math.hypot(dx, dz) || 1;
    segs.push({ dx: dx / len, dz: dz / len, nx: -dz / len, nz: dx / len, len });
  }
  // 每个折线点一左一右两个顶点（左右是相对折线走向而言）
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  const position: number[] = [];
  const normal: number[] = [];
  const index: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    let nx: number;
    let nz: number;
    if (i === 0 || i === pts.length - 1) {
      // 端点：直接用相邻那一段的法线，端口是平的
      const s = segs[i === 0 ? 0 : segs.length - 1];
      nx = s.nx;
      nz = s.nz;
    } else {
      const s0 = segs[i - 1];
      const s1 = segs[i];
      let mx = s0.nx + s1.nx;
      let mz = s0.nz + s1.nz;
      const ml = Math.hypot(mx, mz);
      if (ml < 1e-6) {
        nx = s0.nx;
        nz = s0.nz;
      } else {
        // 拐角：前后两段法线的角平分线，再放大到两条边线的交点（斜接）
        mx /= ml;
        mz /= ml;
        // 角平分线与段法线夹角的余弦越小转角越急；1 / cos 即斜接放大倍数，用 RIBBON_MAX_MITER 封顶
        const scale = Math.min(RIBBON_MAX_MITER, 1 / Math.max(1e-6, mx * s0.nx + mz * s0.nz));
        nx = mx * scale;
        nz = mz * scale;
        // 斜接点顺走向伸进相邻两段的长度：超过那段的一半时，短段两端的内角会互相越过而翻折出重叠
        const reach = Math.max(Math.abs(nx * s0.dx + nz * s0.dz), Math.abs(nx * s1.dx + nz * s1.dz)) * half;
        const limit = Math.min(s0.len, s1.len) / 2;
        if (reach > limit) {
          nx *= limit / reach;
          nz *= limit / reach;
        }
      }
    }
    left.push([pts[i][0] + nx * half, pts[i][1] + nz * half]);
    right.push([pts[i][0] - nx * half, pts[i][1] - nz * half]);
  }

  // 顶点编号：偶数 = 左排，奇数 = 右排
  for (let i = 0; i < pts.length; i++) {
    position.push(left[i][0], y, left[i][1], right[i][0], y, right[i][1]);
    normal.push(0, 1, 0, 0, 1, 0);
  }
  const ptOf = (idx: number): [number, number] => {
    const row = Math.floor(idx / 2);
    return idx % 2 === 0 ? left[row] : right[row];
  };
  const crossAt = (i: number, j: number, k: number): number => {
    const p = ptOf(i);
    const q = ptOf(j);
    const r = ptOf(k);
    return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  };
  /** 按从上方看为正面（二维叉积 < 0，与 flatFootprint 同口径）的绕序写入一个三角形 */
  const pushTri = (i: number, j: number, k: number) => {
    index.push(...(crossAt(i, j, k) < 0 ? [i, j, k] : [i, k, j]));
  };
  for (let i = 1; i < pts.length; i++) {
    const aL = (i - 1) * 2;
    const aR = aL + 1;
    const bL = i * 2;
    const bR = bL + 1;
    // 每段一个四边形，切成两个三角形。默认沿 右_{i-1}–左_i 切；拐角被收窄后四边形可能非凸，
    // 这时两个三角形绕序会不一致（出现翻折的细条），改沿 左_{i-1}–右_i 切
    if (crossAt(aL, bL, aR) * crossAt(aR, bL, bR) < 0) {
      pushTri(aL, bL, bR);
      pushTri(aL, bR, aR);
    } else {
      pushTri(aL, bL, aR);
      pushTri(aR, bL, bR);
    }
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  geo.setIndex(index);
  return geo;
}

/** 折线弧长中点 */
function polylineMidpoint(points: [number, number][]): [number, number] {
  if (points.length === 0) return [0, 0];
  if (points.length === 1) return points[0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  if (!(total > 0)) return points[0];
  let remain = total / 2;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!(seg > 0)) continue;
    if (remain <= seg) {
      const u = remain / seg;
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
    }
    remain -= seg;
  }
  return points[points.length - 1];
}

/** 软件渲染检测：SwiftShader/llvmpipe 下必须走 low 档（否则首帧即可卡死页面） */
function detectTier(renderer: THREE.WebGLRenderer): { tier: QualityTier; renderer: string } {
  let name = 'unknown';
  try {
    const gl = renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) name = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL));
    else name = String(gl.getParameter(gl.RENDERER));
  } catch {
    /* 某些浏览器禁用该扩展 */
  }
  if (/swiftshader|software|llvmpipe|basic render|angle \(google/i.test(name)) {
    return { tier: 'low', renderer: name };
  }
  const cores = navigator.hardwareConcurrency ?? 4;
  const dpr = window.devicePixelRatio || 1;
  if (cores <= 4 || dpr > 2.5) return { tier: 'low', renderer: name };
  if (cores <= 8) return { tier: 'medium', renderer: name };
  return { tier: 'high', renderer: name };
}

/** 让出主线程一帧，避免长任务被判页面无响应 */
function yieldFrame(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

interface RobotPlayer {
  route: RobotRoute;
  rig: RobotRig;
  colorHex: number;
  /** 分段采样表（只含巡检段，不含返程） */
  legs: Array<{
    samples: [number, number][];
    cum: number[];
    len: number;
    dist0: number;
    travelS: number;
    startS: number;
    arriveS: number;
    /** 让行停车点（弧长，相对本段起点）与停留秒数 */
    holdAtM: number;
    holdS: number;
  }>;
  /** 返程动画段（末站 → 出发点），无返程时为 null */
  returnEntry: {
    samples: [number, number][];
    cum: number[];
    len: number;
    dist0: number;
    travelS: number;
    startS: number;
    arriveS: number;
    holdAtM: number;
    holdS: number;
  } | null;
  samples: [number, number][];
  cum: number[];
  totalLen: number;
  yaw: number;
  /** 当前横移量（米，右为正）；每帧向目标值平滑过渡 */
  lateral: number;
}

interface PlayerPose {
  x: number;
  z: number;
  speed: number;
  status: RobotStatus;
  target: string | null;
  progress: number;
  traveled: number;
  yaw: number;
  /** 当前站序号（-1 = 未出发/已归位） */
  stopIndex: number;
  phase: 'standby' | 'patrol' | 'return' | 'done';
  returnProgress: number;
  /** 是否正停在路上让行 */
  yielding?: boolean;
}

/** 一个活跃动态障碍的场景对象：圆环 + 内部填充盘 + 临时封路色带（没有被封边时为 null） */
interface OpsObstacleVisual {
  sig: string;
  /** 圆环 */
  mesh: THREE.Mesh;
  /** 圆环内部的淡色填充盘 */
  fill: THREE.Mesh;
  /** 被封路段色带（一个障碍合成一份几何） */
  blocked: THREE.Mesh | null;
}

export async function createPatrolScene(
  canvas: HTMLCanvasElement,
  opts: PatrolSceneOptions = {},
): Promise<PatrolScene> {
  const onProgress = opts.onProgress ?? (() => {});
  onProgress('正在加载三校区巡检数据…');
  // 数据加载超时保护：fetch 挂起时弹出错误，而不是永远停在加载态
  const dataCtrl = new AbortController();
  const dataTimer = setTimeout(() => dataCtrl.abort(new Error('巡检数据加载超时（20s），请检查 dev 服务器')), 20000);
  opts.signal?.addEventListener('abort', () => dataCtrl.abort(opts.signal?.reason), { once: true });
  let dataset: PatrolDataset;
  try {
    dataset = await loadPatrolDataset(dataCtrl.signal);
  } finally {
    clearTimeout(dataTimer);
  }
  const campusName = new Map(dataset.campuses.map((c) => [c.key, c.name]));
  // 点位直查表：编号 → 元数据（装载 dataset 后一次建好）
  const pointIndex = buildPointIndex(dataset.catalog, dataset.graphs);

  // ---------- 渲染器 / 场景 / 相机 ----------
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  // 先建渲染器再定档：软件渲染（SwiftShader 等）必须强制 low，
  // 否则 42 万面的机器狗首帧即可把渲染进程卡死（Edge 弹"页面无响应"）
  const detected = detectTier(renderer);
  const forced =
    opts.tier ?? parseTierOverride(typeof window === 'undefined' ? '' : window.location.search);
  const tier: QualityTier = forced ?? detected.tier;
  const tierSource: 'auto' | 'forced' = forced ? 'forced' : 'auto';
  const rendererName = forced
    ? `${detected.renderer}（自动=${detected.tier} → 强制 ${forced}）`
    : detected.renderer;
  if (forced && forced !== 'low' && detected.tier === 'low') {
    console.warn('[patrol] 检测到软件渲染/低配，但 URL 强制高画质，可能卡顿；仅用于读数');
  }
  const pixelRatio = tier === 'high' ? Math.min(window.devicePixelRatio, 2) : tier === 'medium' ? 1.25 : 1;
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(canvas.clientWidth || 1280, canvas.clientHeight || 720, false);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdfe6ec);
  scene.fog = new THREE.Fog(0xdfe6ec, 1800, 4200);

  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 6000);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.minDistance = 60;
  controls.maxDistance = 4000;

  // 初始机位：三校区总览
  const allMin = [Infinity, Infinity];
  const allMax = [-Infinity, -Infinity];
  for (const c of dataset.campuses) {
    allMin[0] = Math.min(allMin[0], c.extent[0]);
    allMin[1] = Math.min(allMin[1], c.extent[1]);
    allMax[0] = Math.max(allMax[0], c.extent[2]);
    allMax[1] = Math.max(allMax[1], c.extent[3]);
  }
  const cx = (allMin[0] + allMax[0]) / 2;
  const cz = (allMin[1] + allMax[1]) / 2;
  const span = Math.max(allMax[0] - allMin[0], allMax[1] - allMin[1]);
  camera.position.set(cx - span * 0.42, span * 0.62, cz + span * 0.55);
  controls.target.set(cx, 0, cz);

  // ---------- 灯光 ----------
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb0a894, 1.05));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.5);
  sun.position.set(cx - 600, 900, cz + 500);
  scene.add(sun);
  scene.add(new THREE.AmbientLight(0xffffff, 0.25));

  // ---------- 静态图层（分阶段 + 让帧，避免长任务阻塞被判假死） ----------
  const staticGroups: THREE.Group[] = [];
  const addStatic = (g: THREE.Group) => {
    staticGroups.push(g);
    scene.add(g);
  };
  onProgress('正在平整场地与绿化…');
  addStatic(createGround(dataset.campuses));
  // 先装配场地贴图，拿到「已贴图 venue」集合后，纯色底跳过它们
  // （否则 rect 贴图 y=0.05 会被纯色底 y=0.06 整片盖住）
  const texturedVenues = await loadTexturedVenues(dataset.venues);
  if (texturedVenues) addStatic(texturedVenues.group);
  addStatic(createVenueMeshes(dataset.venues, { excludeIds: texturedVenues?.excludeIds }));
  // layout-fallback 的"纯区域"体育场地（北校网球场、东校运动场）：
  // 平铺 #4D9463（MeshBasic 直出）+ #CE5C54 红线勾边；若该块会压住已贴图场地则跳过（如东校 LY-B039 压着 10 块球场）
  {
    const painted = new Set(texturedVenues?.venueIds ?? []);
    const bbox = (f: [number, number][]) => {
      let x0 = Infinity;
      let x1 = -Infinity;
      let z0 = Infinity;
      let z1 = -Infinity;
      for (const [x, z] of f) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        z0 = Math.min(z0, z);
        z1 = Math.max(z1, z);
      }
      return [x0, z0, x1, z1];
    };
    const paintedBoxes = dataset.venues.filter((v) => painted.has(v.id)).map((v) => bbox(v.footprint));
    const fields = dataset.buildings.filter((b) => {
      if (b.source !== 'layout-fallback' || b.category !== 'sports') return false;
      const [x0, z0, x1, z1] = bbox(b.footprint);
      return !paintedBoxes.some(([px0, pz0, px1, pz1]) => Math.min(x1, px1) > Math.max(x0, px0) && Math.min(z1, pz1) > Math.max(z0, pz0));
    });
    if (fields.length > 0) addStatic(createSimpleFields(fields));
  }
  // 北校 59 棵实测树改为与 procedural 树一致的圆形贴图公告板；
  // 旧 ConeGeometry(…, 6) 俯视就是正六边形，且旧位置未随新路网避让。
  // 树改为 Blender 立体模型后不再需要贴图，直接装配并剔除压路面的树。
  await yieldFrame();
  onProgress('正在铺设道路与建筑…');
  const asphalt = await loadAsphaltTexture();
  // 可通行路面计划：非 service 可通行路原地换沥青，图边缺口补几何。
  // 只读 graph + roads；不改可通行性、寻路、路线或时刻表。
  const pavingPlan = collectPavingPlan(dataset.roads, dataset.graphs, {
    buildings: dataset.buildings,
    venues: dataset.venues,
  });
  addStatic(createRoadMeshes(dataset.roads, asphalt, pavingPlan.recolorRoadIds));
  addStatic(createPavingPatchMeshes(pavingPlan, asphalt));
  addStatic(createPavedMeshes(dataset.pavedAreas));
  // 南校：楼间全是路 → 沿建筑轮廓铺 12 m 环带，相邻楼自然连成片
  addStatic(createCourtyardPaving(dataset.buildings, 'south', { width: 12, y: 0.1 }));
  // 道路中心线只作调试：?debug=roads 打开
  const roadLines = createRoadLines(dataset.roads);
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === 'roads') {
    roadLines.visible = true;
  }
  addStatic(roadLines);
  const materials = await loadBuildingMaterials();
  addStatic(createBuildingMeshes(dataset.buildings, materials));
  if (tier === 'high') addStatic(createBuildingOutlines(dataset.buildings));
  await yieldFrame();
  onProgress('正在种植绿化与标注…');
  {
    // 树是 Blender 导出的立体模型（tree-model.ts），不再依赖贴图公告板
    if (tier !== 'low') addStatic(createExplicitTrees(dataset.trees, dataset.roads));
    // 南校区（Gate 2 验收版）
    addStatic(
      createTreesFromPolygons(dataset.venues, dataset.buildings, {
        campus: 'south',
        perAreaM2: 60,
        roads: dataset.roads,
        nearBuildingClearanceM: 7,
      }),
    );
    // 北校区（Gate 3）：绿地略稀，避免遮挡建筑
    // 观赏池广场范围内一棵都不种（本人 2026-11-12），其余树的位置与尺寸保持不变
    addStatic(
      createTreesFromPolygons(dataset.venues, dataset.buildings, {
        campus: 'north',
        perAreaM2: 80,
        roads: dataset.roads,
        excludeRects: texturedVenues?.plazaRect ? [texturedVenues.plazaRect] : undefined,
      }),
    );
    // 东校区（Gate 4）
    addStatic(
      createTreesFromPolygons(dataset.venues, dataset.buildings, {
        campus: 'east',
        perAreaM2: 80,
        roads: dataset.roads,
      }),
    );
    // 观赏池广场内不再种树（本人 2026-11-12：广场范围内的树全部移除）
  }
  addStatic(createCampusLabels(dataset.campuses));

  // ---------- 建筑名标签（DOM 叠加，0 draw call） ----------
  // 场地类标签：官网不标但重要的地点（红旗操场、观赏池…），重名加序号
  const venueLabels: ExtraLabel[] = [];
  {
    const counts = new Map<string, number>();
    for (const v of dataset.venues) {
      const n = v.name.trim();
      if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    for (const v of dataset.venues) {
      const n = v.name.trim();
      if (!n) continue;
      let text = n;
      if ((counts.get(n) ?? 0) > 1) {
        const k = (seen.get(n) ?? 0) + 1;
        seen.set(n, k);
        text = `${n} ${k}`;
      }
      venueLabels.push({
        text,
        x: v.centroid[0],
        z: v.centroid[1],
        y: 2,
        priority: 100 + Math.sqrt(Math.max(v.area_m2, 1)),
      });
    }
  }
  const labelLayer = opts.labelLayer
    ? createBuildingLabelLayer(opts.labelLayer, dataset.buildings, venueLabels)
    : null;

  // ---------- 巡检点 / depot 标记 ----------
  const markerGroup = new THREE.Group();
  markerGroup.name = 'patrol-markers';
  const hoverTargets: THREE.Object3D[] = [];
  const markerByName = new Map<string, THREE.Object3D>();
  const markerVisuals = new Map<string, { group: THREE.Group; head: THREE.Mesh; ring: THREE.Mesh }>();
  const MARKER_ON = 0xff8a1f; // 已选中
  const MARKER_OFF = 0x94a3b8; // 未选中
  // 60 个候选点全部立标记；选中态由左侧列表控制（三维标记不响应点击）。
  // 位置用 point_classes 里的 marker —— 已沿"楼心→停靠点"推到楼外，不会被墙体埋住。
  // ?points=active 只看原算例的 10 个（调试用）
  const onlyActive =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('points') === 'active';
  for (const c of dataset.catalog) {
    if (onlyActive && !c.active) continue;
    const [x, z] = c.marker;
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    const color = c.active ? MARKER_ON : MARKER_OFF;
    // 杆要高过树冠（约 8 m），否则鸟瞰时被树遮住
    const poleH = c.active ? 13 : 10;
    const headR = c.active ? 2.4 : 1.9;
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22, 0.22, poleH, 8),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 }),
    );
    pole.position.y = poleH / 2;
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(headR, 12, 10),
      new THREE.MeshBasicMaterial({ color }),
    );
    head.position.y = poleH + headR;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(headR * 1.8, headR * 2.6, 24),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, side: THREE.DoubleSide }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.25;
    g.add(pole, head, ring);
    g.name = `marker-${c.id}`;
    g.userData.pointName = c.name;
    markerGroup.add(g);
    hoverTargets.push(head);
    markerVisuals.set(c.id, { group: g, head, ring });
    if (c.active) markerByName.set(c.name, g);
  }
  // depot 标记：每个出发点一个方块（北校园有 D001 与 D002 两个）
  for (const c of dataset.campuses) {
    const graph = dataset.graphs[c.key];
    for (const d of dataset.depots[c.key]) {
      const node = graph.nodes.find((n) => n.id === d.node);
      if (!node) continue;
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(5, 3, 5),
        new THREE.MeshBasicMaterial({ color: 0x37474f }),
      );
      box.position.set(node.x, 1.5, node.z);
      markerGroup.add(box);
    }
  }
  scene.add(markerGroup);

  // ---------- 点位聚焦标识（翠绿色半透明地环，focusPoint 时从 1 倍放大到 1.6 倍并 3 s 淡出） ----------
  const FOCUS_RING_OPACITY = 0.85;
  const FOCUS_ANIM_S = 0.7;
  const FOCUS_RING_S = 3;
  const focusRingMaterial = new THREE.MeshBasicMaterial({
    color: 0x10b981,
    transparent: true,
    opacity: FOCUS_RING_OPACITY,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
  });
  const focusRing = new THREE.Mesh(new THREE.RingGeometry(4.0, 5.8, 48), focusRingMaterial);
  focusRing.name = 'focus-ring';
  focusRing.rotation.x = -Math.PI / 2;
  focusRing.position.y = 0.6;
  focusRing.visible = false;
  focusRing.renderOrder = 999;
  scene.add(focusRing);

  // ---------- 机器人 ----------
  onProgress('正在装配机器狗…');
  const template = await loadRobotTemplate();
  const robotRoot = new THREE.Group();
  robotRoot.name = 'robots';
  scene.add(robotRoot);

  // ---------- 路线可视化 ----------
  const routeGroup = new THREE.Group();
  routeGroup.name = 'routes';
  scene.add(routeGroup);

  // ---------- 调度台联动（另一套犬与路段，切模式时整组显隐） ----------
  const opsRoot = new THREE.Group();
  opsRoot.name = 'ops-robots';
  opsRoot.visible = false;
  scene.add(opsRoot);
  const opsRouteGroup = new THREE.Group();
  opsRouteGroup.name = 'ops-routes';
  opsRouteGroup.visible = false;
  scene.add(opsRouteGroup);
  const opsObstacleGroup = new THREE.Group();
  opsObstacleGroup.name = 'ops-obstacles';
  opsObstacleGroup.visible = false;
  scene.add(opsObstacleGroup);

  // ---------- 模拟施工区标识（独立 Group，关闭时隐藏） ----------
  const riskZoneGroup = new THREE.Group();
  riskZoneGroup.name = 'risk-zones';
  riskZoneGroup.visible = false;
  scene.add(riskZoneGroup);

  // ---------- 状态 ----------
  let k = dataset.config.fleet.kRobots;
  let playing = false;
  /** 是否点过「启动巡检」；未启动时所有犬显示 standby */
  let started = false;
  /** 演示默认 4×（20 分钟巡检压到 5 分钟看完），可用滑块改 1~10× */
  let speedMultiplier = 4;
  let simTimeS = 0;
  let selection = initialSelection(dataset.catalog, selectionQuota(k));
  /** 主路线规划器：默认最短路 Dijkstra；A* 只在控制台按需开启 */
  let routePlanner: RoutePlannerMode = 'dijkstra';
  /** 模拟施工区演示开关（默认关） */
  let riskDemo = false;
  /** 当前模拟施工区选中的风险边：按校区隔离（edgeKey → 等效米罚款；三校区节点 id 重名会撞键） */
  let riskEdgesByCampus: Map<CampusKey, Map<string, number>> = new Map();
  /** 最短路 vs A* 对比汇总（内部状态；HUD 出口做纯 JSON 拷贝） */
  let routeCompare: RouteCompare = emptyRouteCompareState();
  /** 图对象 → 校区（pathFinder 按图对象分发用） */
  const graphCampus = new Map<CampusGraph, CampusKey>();
  for (const campusKey of ['north', 'south', 'east'] as CampusKey[]) {
    graphCampus.set(dataset.graphs[campusKey], campusKey);
  }
  let pointsProblems: string[] = [];
  let points = resolvePatrolPoints(selection, dataset.catalog, dataset.graphs).points;
  let solution: SolveResult;
  /** 全部归位时刻（含返程动画），与 makespan 分开 */
  let animationEndS = 0;
  let players: RobotPlayer[] = [];
  /** 冲突消解结果（横移只在这里，时刻表已含让行） */
  let team: TeamResolution = {
    routes: [],
    sidesteps: [],
    yields: [],
    conflictsBefore: [],
    conflictsAfter: [],
    minGapM: Infinity,
    minGapRawM: Infinity,
  };
  /** 等效代价折算（口径 ②）：横移折算成秒数，只用于对比，不改 makespan */
  let effort: TeamEffort = teamEffort([], [], []);
  const stateCbs = new Set<(s: PatrolHudState) => void>();
  let hoveredPoint: string | null = null;
  /** 第三人称跟随的犬；null = 上帝视角 */
  let followRobotId: number | null = null;
  let savedCamera: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  /** 跟随时临时隐藏标记层（出发点方块会挡住镜头），退出时恢复 */
  let savedMarkerVisible = true;
  let disposed = false;
  /** 点位聚焦相机动画（0.7 s ease-out 三次方）；null = 无动画 */
  let focusAnim: {
    startMs: number;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
    fromCam: THREE.Vector3;
    toCam: THREE.Vector3;
  } | null = null;
  /** 聚焦地环淡出动画起点（毫秒）；null = 未播放 */
  let focusRingStartMs: number | null = null;

  /** 调度台接管模式：犬与路段都来自另一套数据，本地路线整组隐藏 */
  let opsMode = false;
  /** 进入联动前的本地播放状态，退出时原样恢复（回到「原有独立巡检模式」） */
  let opsSavedPlaying = false;
  let opsSnap: OpsSnapshot | null = null;
  let opsRunning = false;
  let opsSpeed = 1;
  let follower: OpsFollower | null = null;
  /** 每台被接管的犬：模型 + 当前路段线 + 路段标识（换了就重建线） */
  const opsRigs = new Map<number, { rig: RobotRig; colorHex: number; legKey: string; line: THREE.Line | null }>();
  /** 活跃动态障碍圈：id → 标识 + 网格（按 id 增删，属性变了也重建） */
  const opsObstacles = new Map<string, OpsObstacleVisual>();
  /** 最近一帧的位姿（第三人称跟随与 HUD 都读这里） */
  const opsPoses = new Map<number, FollowPose>();

  /* ─────────────── 校园行人（学生） ─────────────── */

  /** 人流密度：默认无。模型按需加载，不让首屏为一个可选功能付出代价 */
  let studentDensity: StudentDensity = 'none';
  let studentLayer: StudentLayer | null = null;
  let studentTemplates: StudentTemplates | null = null;
  let studentTemplatesPromise: Promise<StudentTemplates> | null = null;
  let studentWalkNetwork: StudentWalkNetwork | null = null;
  let studentLoading = false;

  function ensureStudentTemplates(): Promise<StudentTemplates> {
    if (!studentTemplatesPromise) {
      studentLoading = true;
      studentTemplatesPromise = loadStudentTemplates().then((t) => {
        studentTemplates = t;
        studentLoading = false;
        return t;
      });
    }
    return studentTemplatesPromise;
  }

  /** 行走换路网络：只建一次，和巡航线求解无关 */
  function ensureStudentWalkNetwork(): StudentWalkNetwork {
    if (!studentWalkNetwork) {
      studentWalkNetwork = buildStudentWalkNetwork({
        roads: dataset.roads,
        buildings: dataset.buildings,
        graphs: dataset.graphs,
        pavedAreas: dataset.pavedAreas,
      });
    }
    return studentWalkNetwork;
  }

  function rebuildStudents(): void {
    if (!studentTemplates || studentDensity === 'none') return;
    const network = ensureStudentWalkNetwork();
    if (!studentLayer) {
      studentLayer = new StudentLayer(studentTemplates, network);
      scene.add(studentLayer.group);
    }
    studentLayer.setPlan(
      buildStudentPlan({
        density: studentDensity,
        buildings: dataset.buildings,
        roads: dataset.roads,
        venues: dataset.venues,
      }),
      network,
    );
  }

  function clearStudents(): void {
    if (!studentLayer) return;
    studentLayer.dispose();
    scene.remove(studentLayer.group);
    studentLayer = null;
  }

  /** 所有机器狗的当前水平位置（本地巡检与调度台接管两种来源都要算） */
  function dogPoints(): { x: number; z: number }[] {
    const out: { x: number; z: number }[] = [];
    for (const p of players) out.push({ x: p.rig.root.position.x, z: p.rig.root.position.z });
    for (const r of opsRigs.values()) out.push({ x: r.rig.root.position.x, z: r.rig.root.position.z });
    return out;
  }

  const solveInputBase = {
    graphs: dataset.graphs,
    speedMps: dataset.config.fleet.speedMps,
    serviceTimeS: dataset.config.fleet.serviceTimeS,
    maxRouteTimeS: dataset.config.fleet.maxRouteTimeS,
    animateReturn: true,
  };

  interface RecordedPath {
    nodes: string[];
    length: number;
  }

  const CAMPUS_KEYS: CampusKey[] = ['north', 'south', 'east'];

  function legKeyOf(campus: CampusKey, from: string, to: string): string {
    return `${campus}|${from}|${to}`;
  }

  interface LegCostInfo {
    nodes: string[];
    length: number;
    cost: number;
    breakdown: CostBreakdown;
  }

  /** 单腿计价：A* 用 find 的 costBreakdown；最短路用 planner.costOf(最短路节点序列) */
  function legCostInfo(
    route: RobotRoute,
    from: string,
    to: string,
    mode: RoutePlannerMode,
    baseRecords: Map<string, RecordedPath>,
    astarRecords: Map<string, AStarResult>,
    planners: Map<CampusGraph, AStarPlanner>,
  ): LegCostInfo | null {
    const graph = dataset.graphs[route.campus];
    const planner = planners.get(graph);
    const key = legKeyOf(route.campus, from, to);
    if (mode === 'astar') {
      const res = astarRecords.get(key) ?? (planner ? planner.find(from, to) : null);
      if (!res) return null;
      return { nodes: res.nodes, length: res.length, cost: res.cost, breakdown: res.costBreakdown };
    }
    const rec = baseRecords.get(key);
    const fallback = rec ? null : shortestPath(graph, from, to);
    const nodes = rec ? rec.nodes : fallback?.nodes;
    if (!nodes || nodes.length === 0) return null;
    const length = rec ? rec.length : fallback?.length ?? 0;
    if (!planner) {
      return {
        nodes,
        length,
        cost: 0,
        breakdown: {
          roadCost: 0,
          turnCost: 0,
          riskCost: 0,
          turns: { left: 0, right: 0, uTurn: 0 },
          metersByRoad: {},
          riskEdgesPassed: [],
        },
      };
    }
    const cr = planner.costOf(nodes);
    return {
      nodes,
      length,
      cost: cr.cost,
      breakdown: {
        roadCost: cr.roadCost,
        turnCost: cr.turnCost,
        riskCost: cr.riskCost,
        turns: cr.turns,
        metersByRoad: cr.metersByRoad,
        riskEdgesPassed: cr.riskEdgesPassed,
      },
    };
  }

  /** 汇总一份方案：按「去程各腿 + 返程腿」累计里程 / 代价 / 转弯 / 各级里程 / 风险穿越 / makespan */
  function summarizeRoutes(
    solve: SolveResult,
    mode: RoutePlannerMode,
    baseRecords: Map<string, RecordedPath>,
    astarRecords: Map<string, AStarResult>,
    planners: Map<CampusGraph, AStarPlanner>,
  ): RouteCompareSummary {
    const side = emptyCompareSummary();
    side.makespanS = Number.isFinite(solve.makespanS) ? solve.makespanS : 0;
    for (const route of solve.routes) {
      const campusRisk = riskEdgesByCampus.get(route.campus);
      const pairs = outboundLegPairs(route);
      if (route.stops.length > 0) {
        pairs.push({ from: route.stops[route.stops.length - 1].point.graphNode, to: route.depotNode });
      }
      for (const pair of pairs) {
        const leg = legCostInfo(route, pair.from, pair.to, mode, baseRecords, astarRecords, planners);
        if (!leg) continue;
        side.distanceM += leg.length;
        side.cost += leg.cost;
        side.turns.left += leg.breakdown.turns.left;
        side.turns.right += leg.breakdown.turns.right;
        side.turns.uTurn += leg.breakdown.turns.uTurn;
        side.serviceM += leg.breakdown.metersByRoad.service ?? 0;
        side.pathM += leg.breakdown.metersByRoad.path ?? 0;
        if (campusRisk) side.riskPassed += countRiskEdgeTraversals(leg.nodes, campusRisk);
      }
    }
    return side;
  }

  function outboundSignature(
    route: RobotRoute,
    mode: RoutePlannerMode,
    baseRecords: Map<string, RecordedPath>,
    astarRecords: Map<string, AStarResult>,
    planners: Map<CampusGraph, AStarPlanner>,
  ): string {
    const parts: string[] = [];
    for (const pair of outboundLegPairs(route)) {
      const leg = legCostInfo(route, pair.from, pair.to, mode, baseRecords, astarRecords, planners);
      parts.push(leg ? leg.nodes.join('>') : '∅');
    }
    return parts.join('|');
  }

  function buildRouteCompare(
    baseSolve: SolveResult,
    astarSolve: SolveResult,
    baseRecords: Map<string, RecordedPath>,
    astarRecords: Map<string, AStarResult>,
    planners: Map<CampusGraph, AStarPlanner>,
  ): RouteCompare {
    const dijkstra = summarizeRoutes(baseSolve, 'dijkstra', baseRecords, astarRecords, planners);
    const astar = summarizeRoutes(astarSolve, 'astar', baseRecords, astarRecords, planners);
    const baseSig = new Map<string, string>();
    const astarSig = new Map<string, string>();
    for (const route of baseSolve.routes) {
      baseSig.set(
        `${route.campus}:${route.robotId}`,
        outboundSignature(route, 'dijkstra', baseRecords, astarRecords, planners),
      );
    }
    for (const route of astarSolve.routes) {
      astarSig.set(
        `${route.campus}:${route.robotId}`,
        outboundSignature(route, 'astar', baseRecords, astarRecords, planners),
      );
    }
    let routeDiffDogs = 0;
    const allKeys = new Set<string>([...baseSig.keys(), ...astarSig.keys()]);
    for (const key of allKeys) {
      if ((baseSig.get(key) ?? '') !== (astarSig.get(key) ?? '')) routeDiffDogs++;
    }
    return { dijkstra, astar, riskZoneCount: totalRiskZoneCount(), routeDiffDogs };
  }

  function totalRiskZoneCount(): number {
    let total = 0;
    for (const campusMap of riskEdgesByCampus.values()) total += campusMap.size;
    return total;
  }

  /* ─────────────── 模拟施工区三维标识 ─────────────── */

  const RISK_ZONE_COLOR = 0xf97316;

  function disposeRiskZoneObject(obj: THREE.Object3D) {
    const rec = obj as unknown as {
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
    };
    rec.geometry?.dispose();
    const mat = rec.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else mat?.dispose();
  }

  function clearRiskZones() {
    while (riskZoneGroup.children.length > 0) {
      const child = riskZoneGroup.children[0];
      riskZoneGroup.remove(child);
      disposeRiskZoneObject(child);
    }
  }

  /** riskDemo 开启时：每条风险边中点画橙色半透明圆环（半径约 4 m，贴地略抬高）并把边线染橙 */
  function syncRiskZones(edgesByCampus: Map<CampusKey, Map<string, number>>) {
    clearRiskZones();
    if (!riskDemo || opsMode || totalRiskZoneCount() === 0) {
      riskZoneGroup.visible = false;
      return;
    }
    riskZoneGroup.visible = true;
    for (const campus of CAMPUS_KEYS) {
      const edges = edgesByCampus.get(campus);
      if (!edges || edges.size === 0) continue;
      const graph = dataset.graphs[campus];
      const keys = [...edges.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of keys) {
        for (const e of graph.edges) {
          if (e.blocked) continue;
          if (edgeKey(e.from, e.to) !== key) continue;
          const points = edgeGeometryPoints(graph, e);
          if (points.length < 2) continue;
          const [mx, mz] = polylineMidpoint(points);
          const ring = new THREE.Mesh(
            new THREE.RingGeometry(3.4, 4.0, 40),
            new THREE.MeshBasicMaterial({
              color: RISK_ZONE_COLOR,
              transparent: true,
              opacity: 0.5,
              depthWrite: false,
              side: THREE.DoubleSide,
            }),
          );
          ring.rotation.x = -Math.PI / 2;
          ring.position.set(mx, 0.35, mz);
          ring.renderOrder = 1;
          ring.name = `risk-zone-${campus}-${key}`;
          riskZoneGroup.add(ring);
          const lineGeo = new THREE.BufferGeometry().setFromPoints(
            points.map(([x, z]) => new THREE.Vector3(x, 1.05, z)),
          );
          const line = new THREE.Line(
            lineGeo,
            new THREE.LineBasicMaterial({ color: RISK_ZONE_COLOR, transparent: true, opacity: 0.95 }),
          );
          line.name = `risk-edge-${campus}-${key}`;
          riskZoneGroup.add(line);
        }
      }
    }
  }

  function solveNow() {
    // 控制台走「一犬一点」派工：北校园第二台犬从 N168（图书馆北）出发
    const agents = buildAgents(k, dataset.depots);

    // 1) 基线解：记录版最短路（内部仍走 routes.shortestPath，结果与不传 pathFinder 完全一致）
    const baseRecords = new Map<string, RecordedPath>();
    const recordingFinder: PathFinder = (graph, from, to) => {
      const res = shortestPath(graph, from, to);
      if (res) {
        const campus = graphCampus.get(graph);
        if (campus) baseRecords.set(legKeyOf(campus, from, to), { nodes: res.nodes, length: res.length });
      }
      return res;
    };
    const baseSolve = solvePatrol(
      { ...solveInputBase, points, agents, pathFinder: recordingFinder },
      k,
    );

    let currentSolve: SolveResult = baseSolve;

    // opsMode 下不算 A* 解（本地选点/规划器切换在接管期间本就无效）
    if (!opsMode) {
      // 2) 模拟施工区：开启时按基线解各犬去程腿确定性选边；按校区分桶避免裸 edgeKey 跨校区撞键
      riskEdgesByCampus = new Map<CampusKey, Map<string, number>>();
      if (riskDemo) {
        const demoLegs: Array<{ campus: CampusKey; from: string; to: string; nodes: string[] }> = [];
        for (const route of baseSolve.routes) {
          for (const pair of outboundLegPairs(route)) {
            const rec = baseRecords.get(legKeyOf(route.campus, pair.from, pair.to));
            const nodes = rec
              ? rec.nodes
              : shortestPath(dataset.graphs[route.campus], pair.from, pair.to)?.nodes ?? [];
            demoLegs.push({ campus: route.campus, from: pair.from, to: pair.to, nodes });
          }
        }
        const byCampus = pickDemoRiskEdgesByCampus(demoLegs, dataset.graphs);
        for (const campus of CAMPUS_KEYS) {
          riskEdgesByCampus.set(campus, byCampus.get(campus) ?? new Map<string, number>());
        }
      } else {
        for (const campus of CAMPUS_KEYS) riskEdgesByCampus.set(campus, new Map<string, number>());
      }

      // 3) 每校区建一个 A* 规划器，再解一次（pathFinder 按图对象所属校区分发；各用本校风险边）
      const planners = new Map<CampusGraph, AStarPlanner>();
      for (const campus of CAMPUS_KEYS) {
        const graph = dataset.graphs[campus];
        planners.set(
          graph,
          new AStarPlanner(graph, ASTAR_DEFAULT_WEIGHTS, { riskEdges: riskEdgesByCampus.get(campus) }),
        );
      }
      const astarRecords = new Map<string, AStarResult>();
      const astarFinder: PathFinder = (graph, from, to) => {
        const planner = planners.get(graph);
        if (!planner) return null;
        const res = planner.find(from, to);
        if (!res) return null;
        const campus = graphCampus.get(graph);
        if (campus) astarRecords.set(legKeyOf(campus, from, to), res);
        return { nodes: res.nodes, length: res.length };
      };
      const astarSolve = solvePatrol(
        { ...solveInputBase, points, agents, pathFinder: astarFinder },
        k,
      );
      if (routePlanner === 'astar') currentSolve = astarSolve;

      // 5) 对比统计先于协同让行对当前解的改写（两份方案口径一致）
      routeCompare = buildRouteCompare(baseSolve, astarSolve, baseRecords, astarRecords, planners);
      syncRiskZones(riskEdgesByCampus);
    }

    const r = currentSolve;
    // 节点缺失等装配问题并入硬违约，避免静默丢点
    if (pointsProblems.length > 0) {
      r.hardViolations = [...pointsProblems, ...r.hardViolations];
      r.violations = [...r.hardViolations, ...r.softViolations];
      r.feasible = false;
    }
    // 多机协同：先检测冲突，再按「交叉让行 / 共线横移」消解
    const teamRes = resolveTeam(r.routes, dataset.config.fleet.speedMps, dataset.roads);
    if (teamRes.conflictsBefore.length > 0) {
      r.routes = teamRes.routes;
      r.makespanS = Math.max(...r.routes.map((x) => x.durationS), 0);
    }
    team = teamRes;
    effort = teamEffort(teamRes.routes, teamRes.sidesteps, teamRes.yields);
    solution = r;
    // 全部归位要算上返程腿上的让行停留
    animationEndS = r.routes.length
      ? Math.max(...r.routes.map((x) => x.durationS + x.returnTravelS + (x.returnLeg?.holdS ?? 0)))
      : 0;
  }

  function applyMarkerSelection() {
    const on = new Set(selection);
    for (const [id, v] of markerVisuals) {
      const selected = on.has(id);
      (v.head.material as THREE.MeshBasicMaterial).color.setHex(selected ? MARKER_ON : MARKER_OFF);
      (v.ring.material as THREE.MeshBasicMaterial).color.setHex(selected ? MARKER_ON : MARKER_OFF);
      v.group.scale.setScalar(selected ? 1 : 0.78);
    }
  }

  /** 改选点位：幂等 diff → 重解 → 复位 → 重建 */
  function applySelection(nextIds: string[], force = false) {
    const clean = nextIds.filter((id) => pointIndex.has(id));
    const a = [...clean].sort().join('|');
    const b = [...selection].sort().join('|');
    if (!force && a === b) return;
    selection = clean;
    const resolved = resolvePatrolPoints(selection, dataset.catalog, dataset.graphs);
    points = resolved.points;
    pointsProblems = resolved.problems;
    solveNow();
    simTimeS = 0;
    started = false;
    playing = false;
    buildPlayers();
    applyMarkerSelection();
    emitState();
  }

  /** 点位聚焦：编号查不到返回 false；查得到则平滑挪相机并播放翠绿地环 */
  function focusOnPoint(id: string): boolean {
    const meta = pointIndex.get(id);
    if (!meta) return false;
    if (followRobotId !== null) setFollow(null);
    const now = performance.now();
    const fromTarget = controls.target.clone();
    const fromCam = camera.position.clone();
    const dir = fromCam.clone().sub(fromTarget);
    let dist = dir.length();
    if (!(dist > 1e-6)) {
      dir.set(0, 1, 1);
      dist = dir.length();
    }
    dir.normalize();
    const clamped = Math.max(90, Math.min(160, dist));
    const toTarget = new THREE.Vector3(meta.x, 0, meta.z);
    const toCam = toTarget.clone().addScaledVector(dir, clamped);
    focusAnim = { startMs: now, fromTarget, toTarget, fromCam, toCam };
    controls.enabled = false;
    focusRing.position.set(meta.x, 0.6, meta.z);
    focusRing.scale.setScalar(1);
    focusRingMaterial.opacity = FOCUS_RING_OPACITY;
    focusRing.visible = true;
    focusRingStartMs = now;
    return true;
  }

  /** 每帧推进聚焦相机缓动与地环淡出 */
  function updateFocusAnimation() {
    const now = performance.now();
    if (focusAnim) {
      const elapsed = Math.max(0, (now - focusAnim.startMs) / 1000);
      const t = Math.min(1, elapsed / FOCUS_ANIM_S);
      const e = 1 - Math.pow(1 - t, 3);
      camera.position.lerpVectors(focusAnim.fromCam, focusAnim.toCam, e);
      controls.target.lerpVectors(focusAnim.fromTarget, focusAnim.toTarget, e);
      if (t >= 1) {
        focusAnim = null;
        controls.enabled = true;
        controls.update();
      }
    }
    if (focusRingStartMs !== null) {
      const elapsed = Math.max(0, (now - focusRingStartMs) / 1000);
      const t = Math.min(1, elapsed / FOCUS_RING_S);
      focusRing.scale.setScalar(1 + 0.6 * t);
      focusRingMaterial.opacity = FOCUS_RING_OPACITY * (1 - t);
      if (t >= 1) {
        focusRing.visible = false;
        focusRingStartMs = null;
      }
    }
  }

  /** 用户操作打断聚焦动画：恢复轨道控制并更新一次 */
  function onFocusInterrupt() {
    if (!focusAnim) return;
    focusAnim = null;
    controls.enabled = true;
    controls.update();
  }
  canvas.addEventListener('pointerdown', onFocusInterrupt);
  canvas.addEventListener('wheel', onFocusInterrupt, { passive: true });

  /** 进入/退出第三人称跟随；回上帝视角时恢复原相机位姿 */
  function setFollow(id: number | null) {
    const valid = id !== null && (players.some((p) => p.route.robotId === id) || opsRigs.has(id)) ? id : null;
    if (valid === followRobotId) return;
    if (valid !== null && focusAnim) {
      // 聚焦缓动进行中进入第三人称跟随：先落到缓动终点并取消聚焦动画，
      // 避免跟随相机被插值覆盖、退出跟随时记下动画中途的位姿。
      camera.position.copy(focusAnim.toCam);
      controls.target.copy(focusAnim.toTarget);
      focusAnim = null;
    }
    if (followRobotId === null && valid !== null) {
      savedCamera = { pos: camera.position.clone(), target: controls.target.clone() };
      savedMarkerVisible = markerGroup.visible;
      markerGroup.visible = false;
    }
    followRobotId = valid;
    if (valid === null) {
      controls.enabled = true;
      markerGroup.visible = savedMarkerVisible;
      if (savedCamera) {
        camera.position.copy(savedCamera.pos);
        controls.target.copy(savedCamera.target);
        savedCamera = null;
        controls.update();
      }
    } else {
      controls.enabled = false;
    }
    emitState();
  }

  /** 第三人称：跟在狗后上方，朝行进方向看 */
  function updateFollowCamera(dt: number) {
    let px: number;
    let pz: number;
    let pyaw: number;
    if (opsMode) {
      const pose = followRobotId === null ? undefined : opsPoses.get(followRobotId);
      if (!pose) return;
      px = pose.x;
      pz = pose.z;
      pyaw = pose.yaw;
    } else {
      const player = players.find((p) => p.route.robotId === followRobotId);
      if (!player) return;
      const pose = playerPose(player, simTimeS);
      px = pose.x;
      pz = pose.z;
      pyaw = pose.yaw;
    }
    const fx = Math.sin(pyaw);
    const fz = Math.cos(pyaw);
    // 指数平滑：帧率无关
    const k = 1 - Math.exp(-Math.max(0.001, dt) * 8);
    camera.position.x += (px - fx * 8 - camera.position.x) * k;
    camera.position.z += (pz - fz * 8 - camera.position.z) * k;
    camera.position.y += (4.2 - camera.position.y) * k;
    camera.lookAt(px + fx * 4, 1.2, pz + fz * 4);
  }

  solveNow();
  applyMarkerSelection();

  function clearRoutes() {
    while (routeGroup.children.length) routeGroup.remove(routeGroup.children[0]);
    while (robotRoot.children.length) robotRoot.remove(robotRoot.children[0]);
    players.forEach((p) => p.rig.dispose());
    players = [];
  }

  function buildPlayers() {
    clearRoutes();
    for (const route of solution.routes) {
      const colorHex = ROBOT_COLORS[route.robotId % ROBOT_COLORS.length];
      // 路线：站数多（全选 60 点）时改细线，TubeGeometry 会随折线点数爆炸
      if (route.stops.length > 0) {
        if (route.stops.length > 20) {
          const geo = new THREE.BufferGeometry().setFromPoints(
            route.path.map(([x, z]) => new THREE.Vector3(x, 0.42, z)),
          );
          routeGroup.add(
            new THREE.Line(
              geo,
              new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.85 }),
            ),
          );
        } else {
          const tube = new THREE.Mesh(
            pathTube(route.path, 0.55, 0.42),
            new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: 0.75 }),
          );
          routeGroup.add(tube);
        }
      }
      const rig = createRobot(template, colorHex, route.robotId);
      robotRoot.add(rig.root);

      // 预计算巡检分段采样 + 全局累积距离
      let dist0 = 0;
      const legs = route.legs.map((leg: RouteLeg, i: number) => {
        const samples = resamplePath(leg.line, 2.5);
        const cum: number[] = [0];
        for (let j = 1; j < samples.length; j++) {
          cum.push(
            cum[j - 1] + Math.hypot(samples[j][0] - samples[j - 1][0], samples[j][1] - samples[j - 1][1]),
          );
        }
        const len = cum[cum.length - 1];
        const entry = {
          samples,
          cum,
          len,
          dist0,
          travelS: leg.travelS,
          startS: i === 0 ? 0 : route.stops[i - 1].leaveS,
          arriveS: route.stops[i].arriveS,
          holdAtM: leg.holdAtM ?? 0,
          holdS: leg.holdS ?? 0,
        };
        dist0 += len;
        return entry;
      });

      // 返程段单独一份采样（不进 legs，保证 legs.length === stops.length）
      let returnEntry: RobotPlayer['returnEntry'] = null;
      if (route.returnLeg && route.returnTravelS > 0) {
        const samples = resamplePath(route.returnLeg.line, 2.5);
        const cum: number[] = [0];
        for (let j = 1; j < samples.length; j++) {
          cum.push(
            cum[j - 1] + Math.hypot(samples[j][0] - samples[j - 1][0], samples[j][1] - samples[j - 1][1]),
          );
        }
        const len = cum[cum.length - 1];
        returnEntry = {
          samples,
          cum,
          len,
          dist0,
          travelS: route.returnTravelS,
          startS: route.durationS,
          arriveS: route.durationS + route.returnTravelS + (route.returnLeg.holdS ?? 0),
          holdAtM: route.returnLeg.holdAtM ?? 0,
          holdS: route.returnLeg.holdS ?? 0,
        };
        dist0 += len;
      }

      const allSamples: [number, number][] = [];
      const pushSample = (p: [number, number]) => {
        const last = allSamples[allSamples.length - 1];
        if (last && Math.hypot(last[0] - p[0], last[1] - p[1]) < 1e-6) return;
        allSamples.push(p);
      };
      for (const leg of legs) for (const p of leg.samples) pushSample(p);
      if (returnEntry) for (const p of returnEntry.samples) pushSample(p);
      // cum 必须与 samples 严格等长。旧写法从 [0] 起再 push 一次 0，
      // 会让 sampleAt 的 hi = samples.length 越界（跑完一趟就崩）。
      const allCum: number[] = [0];
      for (let i = 1; i < allSamples.length; i++) {
        allCum.push(
          allCum[i - 1] +
            Math.hypot(allSamples[i][0] - allSamples[i - 1][0], allSamples[i][1] - allSamples[i - 1][1]),
        );
      }

      const depot = route.path[0];
      if (allSamples.length === 0) allSamples.push(depot);
      players.push({
        route,
        rig,
        colorHex,
        legs,
        returnEntry,
        samples: allSamples,
        cum: allCum,
        totalLen: allCum[allCum.length - 1],
        yaw: 0,
        lateral: 0,
      });
      // 初始位置：depot
      rig.root.position.set(depot[0], 0, depot[1]);
    }
    // 跟随的犬被换掉（换 K / 改选）→ 回上帝视角
    if (followRobotId !== null && !players.some((p) => p.route.robotId === followRobotId)) {
      setFollow(null);
    }
  }

  function sampleAt(player: RobotPlayer, dist: number): [number, number] {
    const { samples, cum, totalLen } = player;
    if (samples.length === 0) return [0, 0];
    if (dist <= 0) return samples[0];
    if (dist >= totalLen) return samples[samples.length - 1];
    let lo = 0;
    let hi = Math.min(cum.length - 1, samples.length - 1);
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= dist) lo = mid;
      else hi = mid;
    }
    const segLen = cum[hi] - cum[lo] || 1;
    const u = Math.max(0, Math.min(1, (dist - cum[lo]) / segLen));
    const a = samples[lo] ?? samples[samples.length - 1];
    const b = samples[hi] ?? samples[samples.length - 1];
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  }

  /** 一条腿上的行驶进度：开 → 停（让行）→ 继续开 */
  function legTravel(
    leg: { len: number; holdAtM: number; holdS: number },
    elapsed: number,
    speed: number,
  ): { m: number; yielding: boolean } {
    const holdAtM = Math.max(0, Math.min(leg.len, leg.holdAtM || 0));
    const holdS = leg.holdS || 0;
    if (holdS <= 0) return { m: Math.max(0, Math.min(leg.len, elapsed * speed)), yielding: false };
    const before = holdAtM / speed;
    if (elapsed <= before) return { m: Math.max(0, elapsed * speed), yielding: false };
    if (elapsed <= before + holdS) return { m: holdAtM, yielding: true };
    return { m: Math.min(leg.len, holdAtM + (elapsed - before - holdS) * speed), yielding: false };
  }

  /** 机器人在仿真时刻 t 的状态与位姿 */
  function playerPose(player: RobotPlayer, t: number): PlayerPose {
    const { route, legs, totalLen } = player;
    const speed = dataset.config.fleet.speedMps;
    const totalS = route.durationS + route.returnTravelS + (route.returnLeg?.holdS ?? 0);

    if (route.stops.length === 0) {
      const p = route.path[0];
      return {
        x: p[0],
        z: p[1],
        speed: 0,
        status: 'standby',
        target: null,
        progress: 0,
        traveled: 0,
        yaw: player.yaw,
        stopIndex: -1,
        phase: 'standby',
        returnProgress: 0,
      };
    }

    // 全部归位：回出发点（返程不计时，但动画要跑完）
    if (t >= totalS) {
      const p = route.path[0];
      return {
        x: p[0],
        z: p[1],
        speed: 0,
        status: 'done',
        target: null,
        progress: 1,
        traveled: totalLen,
        yaw: player.yaw,
        stopIndex: route.stops.length,
        phase: 'done',
        returnProgress: 1,
      };
    }

    // 巡检已结束 → 返程段
    if (t >= route.durationS) {
      const entry = player.returnEntry;
      if (entry) {
        const seg = legTravel(entry, t - entry.startS, speed);
        const d = entry.dist0 + seg.m;
        const [x, z] = sampleAt(player, d);
        const [x2, z2] = sampleAt(player, entry.dist0 + Math.min(entry.len, seg.m + 0.6));
        return {
          x,
          z,
          speed: seg.yielding ? 0 : speed,
          status: seg.yielding ? 'yield' : 'return',
          target: seg.yielding ? '路口让行' : '返回起点',
          progress: 1,
          traveled: d,
          yaw: Math.atan2(x2 - x, z2 - z),
          stopIndex: route.stops.length,
          phase: 'return',
          returnProgress: entry.len > 0 ? seg.m / entry.len : 0,
          yielding: seg.yielding,
        };
      }
      const p = route.path[0];
      return {
        x: p[0],
        z: p[1],
        speed: 0,
        status: 'done',
        target: null,
        progress: 1,
        traveled: totalLen,
        yaw: player.yaw,
        stopIndex: route.stops.length,
        phase: 'done',
        returnProgress: 1,
      };
    }

    for (let i = 0; i < route.stops.length; i++) {
      const stop = route.stops[i];
      if (t < stop.arriveS) {
        const leg = legs[i];
        if (!leg) break;
        const seg = legTravel(leg, t - leg.startS, speed);
        const d0 = leg.dist0 + seg.m;
        const [x, z] = sampleAt(player, d0);
        const [x2, z2] = sampleAt(player, leg.dist0 + Math.min(leg.len, seg.m + 0.6));
        return {
          x,
          z,
          speed: seg.yielding ? 0 : speed,
          status: seg.yielding ? 'yield' : 'travel',
          target: seg.yielding ? `${stop.point.name} 前让行` : stop.point.name,
          progress: Math.min(1, t / (route.durationS || 1)),
          traveled: d0,
          yaw: Math.atan2(x2 - x, z2 - z),
          stopIndex: i,
          phase: 'patrol',
          returnProgress: 0,
          yielding: seg.yielding,
        };
      }
      if (t < stop.leaveS) {
        const [x, z] = stop.point.displayPos;
        return {
          x,
          z,
          speed: 0,
          status: t < stop.startS ? 'wait' : 'service',
          target: stop.point.name,
          progress: Math.min(1, t / (route.durationS || 1)),
          traveled: legs[i] ? legs[i].dist0 + legs[i].len : 0,
          yaw: player.yaw,
          stopIndex: i,
          phase: 'patrol',
          returnProgress: 0,
        };
      }
    }

    // 数值兜底：停在末站
    const last = route.stops[route.stops.length - 1];
    const [lx, lz] = last.point.displayPos;
    return {
      x: lx,
      z: lz,
      speed: 0,
      status: 'service',
      target: last.point.name,
      progress: 1,
      traveled: totalLen,
      yaw: player.yaw,
      stopIndex: route.stops.length - 1,
      phase: 'patrol',
      returnProgress: 0,
    };
  }

  function updateRobots(dt: number) {
    const FADE = 0.25;
    for (const player of players) {
      const pose = playerPose(player, simTimeS);      // 共线避让：横移量按 sidestep 窗口求目标值，再用 0.25 s 指数平滑滑过去
      const target = started ? sidestepOffsetAt(team.sidesteps, player.route.robotId, simTimeS, 0.35) : 0;
      if (dt <= 0) player.lateral = target;
      else {
        player.lateral += (target - player.lateral) * (1 - Math.exp(-dt / FADE));
        if (Math.abs(target - player.lateral) < 0.01) player.lateral = target;
      }
      // 右手方向 = (-cos yaw, sin yaw)
      const rx = -Math.cos(pose.yaw);
      const rz = Math.sin(pose.yaw);
      player.rig.root.position.set(pose.x + rx * player.lateral, 0, pose.z + rz * player.lateral);
      player.yaw = pose.yaw;
      player.rig.root.rotation.y = player.yaw;
      player.rig.update(dt, pose.speed);
    }
  }

  /* ─────────────── 调度台联动 ─────────────── */

  /** 给某台被接管的犬准备模型（第一次收到它的快照时建） */
  function ensureOpsRig(robotId: number) {
    if (opsRigs.has(robotId)) return;
    const colorHex = ROBOT_COLORS[robotId % ROBOT_COLORS.length];
    const rig = createRobot(template, colorHex, robotId);
    opsRoot.add(rig.root);
    opsRigs.set(robotId, { rig, colorHex, legKey: '', line: null });
  }

  function dropOpsLine(rec: { line: THREE.Line | null }) {
    if (!rec.line) return;
    opsRouteGroup.remove(rec.line);
    rec.line.geometry.dispose();
    const mat = rec.line.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else mat.dispose();
    rec.line = null;
  }

  /** 犬被移出车队（调度台改犬数）：连模型带路段线一起回收 */
  function releaseOpsRig(robotId: number) {
    const rec = opsRigs.get(robotId);
    if (!rec) return;
    dropOpsLine(rec);
    opsRoot.remove(rec.rig.root);
    rec.rig.dispose();
    opsRigs.delete(robotId);
    opsPoses.delete(robotId);
  }

  const OPS_OBSTACLE_COLOR: Record<string, number> = {
    construction: 0xf97316,
    crowd: 0xa855f7,
  };
  /** 圆环线宽上限（m）：原 0.6 在页面里几乎看不出来；下限仍是 0.12 */
  const OPS_OBSTACLE_RING_MAX_THICKNESS_M = 1.2;
  const OPS_OBSTACLE_RING_OPACITY = 0.85;
  /** 圆环内部的填充盘：很淡的同色圆盘，远看时障碍范围一眼可见 */
  const OPS_OBSTACLE_FILL_OPACITY = 0.12;
  const OPS_OBSTACLE_FILL_Y = 0.26;
  /** 临时封路色带：比 3 m 人行道略窄，不把整条路盖满；贴地高度略低于圆环（0.3），避免同高度闪面 */
  const OPS_OBSTACLE_RIBBON_WIDTH_M = 2.4;
  const OPS_OBSTACLE_RIBBON_OPACITY = 0.6;
  const OPS_OBSTACLE_RIBBON_Y = 0.28;

  /** 障碍的一个部件（圆环 / 填充盘 / 色带）：从组里摘下并释放几何与材质；没有该部件时什么都不做 */
  function disposeOpsObstaclePart(part: THREE.Mesh | null) {
    if (!part) return;
    opsObstacleGroup.remove(part);
    part.geometry.dispose();
    const mat = part.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else mat.dispose();
  }

  /** 障碍消失或属性变了：圆环、填充盘、色带一起回收，不留孤儿几何 / 材质 */
  function disposeOpsObstacleMesh(rec: OpsObstacleVisual) {
    disposeOpsObstaclePart(rec.blocked);
    disposeOpsObstaclePart(rec.fill);
    disposeOpsObstaclePart(rec.mesh);
  }

  function clearOpsObstacles() {
    for (const rec of opsObstacles.values()) disposeOpsObstacleMesh(rec);
    opsObstacles.clear();
  }

  /**
   * 临时封路色带：把障碍的 blockedEdgeKeys 逐个对应到所属校区图里的边（无向边键，与内核封边同口径），
   * 取边的几何折线画成贴地色带；一个障碍的所有被封边合成一份几何（一个 mesh、一次 draw call）。
   * 键在图里找不到对应边、或边没有几何时跳过；一条都画不出来返回 null。
   */
  function buildOpsObstacleBlockedMesh(o: ObstacleView, color: number): THREE.Mesh | null {
    // 快照来自另一页面：校区不合法时按「没有被封边」处理，不让整次同步抛错
    const graph = dataset.graphs[o.campus];
    if (!graph) return null;
    const keys = Array.isArray(o.blockedEdgeKeys) ? o.blockedEdgeKeys : [];
    const ribbons: THREE.BufferGeometry[] = [];
    for (const key of keys) {
      for (const e of graph.edges) {
        if (edgeKey(e.from, e.to) !== key) continue;
        const points = edgeGeometryPoints(graph, e);
        if (points.length < 2) continue;
        // 不足半宽的碎边画不出色带（返回空几何），按没有被封边处理
        const ribbon = buildRibbonGeometry(points, OPS_OBSTACLE_RIBBON_WIDTH_M, OPS_OBSTACLE_RIBBON_Y);
        if (ribbon.getAttribute('position').count > 0) ribbons.push(ribbon);
      }
    }
    if (ribbons.length === 0) return null;
    let geo: THREE.BufferGeometry | null = ribbons[0];
    if (ribbons.length > 1) {
      // 合并前的每条色带只是临时几何，合并进总几何后立即释放
      geo = mergeGeometries(ribbons, false);
      for (const g of ribbons) g.dispose();
    }
    if (!geo) return null;
    const mesh = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: OPS_OBSTACLE_RIBBON_OPACITY,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    mesh.renderOrder = 1;
    mesh.name = `obstacle-blocked-${o.id}`;
    return mesh;
  }

  /**
   * 动态障碍圈：施工橙 / 人群紫，半透明平铺地面（y≈0.3），depthWrite=false。
   * 快照坐标与节点/legPath 同一坐标系，直接摆；按障碍 id 增删，id 复用但属性变了也重建。
   * 圆环之外还画两层：内部很淡的填充盘（远看知道范围），沿被封边的贴地色带（临时封住了哪几段路）。
   */
  function syncOpsObstacles(snap: OpsSnapshot) {
    const list = Array.isArray(snap.obstacles) ? snap.obstacles : [];
    const desired = new Set<string>();
    for (const o of list) {
      if (!o || typeof o.id !== 'string') continue;
      desired.add(o.id);
      // 被封边集合也进签名：圆心 / 半径没变但封边变了，色带照样重建
      const blockedEdgeKeys = Array.isArray(o.blockedEdgeKeys) ? o.blockedEdgeKeys : [];
      const sig = `${o.campus}|${o.kind}|${o.x}|${o.z}|${o.radiusM}|${o.startS}|${o.endS}|${blockedEdgeKeys.join(',')}`;
      const rec = opsObstacles.get(o.id);
      if (rec && rec.sig === sig) continue;
      if (rec) disposeOpsObstacleMesh(rec);
      const color = OPS_OBSTACLE_COLOR[o.kind] ?? OPS_OBSTACLE_COLOR.construction;
      const radius = Math.max(0.5, o.radiusM);
      const thickness = Math.min(OPS_OBSTACLE_RING_MAX_THICKNESS_M, Math.max(0.12, radius * 0.04));
      // 填充盘正好铺到圆环内沿，不和圆环叠色
      const inner = Math.max(0.05, radius - thickness);
      const geo = new THREE.RingGeometry(inner, radius, 48);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: OPS_OBSTACLE_RING_OPACITY,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(o.x, 0.3, o.z);
      mesh.renderOrder = 1;
      mesh.name = `obstacle-${o.id}`;
      const fill = new THREE.Mesh(
        new THREE.CircleGeometry(inner, 48),
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: OPS_OBSTACLE_FILL_OPACITY,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      );
      fill.rotation.x = -Math.PI / 2;
      fill.position.set(o.x, OPS_OBSTACLE_FILL_Y, o.z);
      fill.renderOrder = 1;
      fill.name = `obstacle-fill-${o.id}`;
      const blocked = buildOpsObstacleBlockedMesh(o, color);
      opsObstacleGroup.add(mesh);
      opsObstacleGroup.add(fill);
      if (blocked) opsObstacleGroup.add(blocked);
      opsObstacles.set(o.id, { sig, mesh, fill, blocked });
    }
    for (const [id, rec] of opsObstacles) {
      if (!desired.has(id)) {
        disposeOpsObstacleMesh(rec);
        opsObstacles.delete(id);
      }
    }
  }

  /** 路段只在「换了任务/换了起终点」时重建几何，避免每帧 new BufferGeometry */
  function syncOpsLegs(snap: OpsSnapshot) {
    for (const rv of snap.robots) {
      const rec = opsRigs.get(rv.id);
      if (!rec) continue;
      const key = rv.leg ? `${rv.taskId ?? ''}|${rv.status}|${rv.leg.from}>${rv.leg.to}` : '';
      if (key === rec.legKey) continue;
      rec.legKey = key;
      dropOpsLine(rec);
      if (!rv.leg || rv.leg.path.length < 2) continue;
      const geo = new THREE.BufferGeometry().setFromPoints(
        rv.leg.path.map(([x, z]) => new THREE.Vector3(x, 0.5, z)),
      );
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: rec.colorHex, transparent: true, opacity: 0.8 }),
      );
      opsRouteGroup.add(line);
      rec.line = line;
    }
  }

  /** 每帧：沿快照折线按弧长推进，并以真实巡航速度驱动步态 */
  function updateOpsRobots(dt: number) {
    if (!follower) return;
    const poses = follower.step(dt);
    opsPoses.clear();
    for (const pose of poses) {
      opsPoses.set(pose.robotId, pose);
      const rec = opsRigs.get(pose.robotId);
      if (!rec) continue;
      rec.rig.root.position.set(pose.x, 0, pose.z);
      rec.rig.root.rotation.y = pose.yaw;
      rec.rig.update(dt, pose.speedMps);
    }
  }

  function enterOps() {
    if (opsMode) return;
    opsMode = true;
    opsSavedPlaying = playing;
    playing = false;
    robotRoot.visible = false;
    routeGroup.visible = false;
    opsRoot.visible = true;
    opsRouteGroup.visible = true;
    if (!opsObstacleGroup.parent) scene.add(opsObstacleGroup);
    opsObstacleGroup.visible = true;
    riskZoneGroup.visible = false;
    follower = follower ?? new OpsFollower({ cruiseMps: dataset.config.fleet.speedMps });
  }

  function exitOps() {
    if (!opsMode) return;
    opsMode = false;
    opsSnap = null;
    opsRunning = false;
    opsSpeed = 1;
    follower?.reset();
    for (const id of opsRigs.keys()) releaseOpsRig(id);
    clearOpsObstacles();
    scene.remove(opsObstacleGroup);
    opsRoot.visible = false;
    opsRouteGroup.visible = false;
    robotRoot.visible = true;
    routeGroup.visible = true;
    riskZoneGroup.visible = riskDemo && totalRiskZoneCount() > 0;
    // 回到原有独立巡检模式：恢复进入联动前的播放状态
    playing = opsSavedPlaying;
    opsSavedPlaying = false;
    if (followRobotId !== null && !players.some((p) => p.route.robotId === followRobotId)) setFollow(null);
    updateRobots(0);
    emitState();
  }

  function applyOps(snap: OpsSnapshot, meta: OpsFollowMeta = {}) {
    if (!snap || !Array.isArray(snap.robots)) return;
    enterOps();
    follower = follower ?? new OpsFollower({ cruiseMps: dataset.config.fleet.speedMps });
    follower.apply(snap, meta);
    opsSnap = snap;
    opsRunning = meta.running ?? true;
    opsSpeed = Math.max(1, Math.min(10, meta.speed ?? 1));
    const ids = new Set<number>();
    for (const rv of snap.robots) {
      if (!rv || typeof rv.id !== 'number') continue;
      ids.add(rv.id);
      ensureOpsRig(rv.id);
    }
    for (const id of opsRigs.keys()) if (!ids.has(id)) releaseOpsRig(id);
    syncOpsLegs(snap);
    syncOpsObstacles(snap);
    // 立刻落位一次：第一帧不要停在原点（step(0) 只同步坐标不推进）
    updateOpsRobots(0);
    if (followRobotId !== null && !opsRigs.has(followRobotId)) setFollow(null);
    emitState();
  }

  /** 被接管的犬在 HUD 上的卡片（字段沿用本地 RobotHudState，避免两套 UI） */
  function opsHudRobots(): RobotHudState[] {
    const out: RobotHudState[] = [];
    for (const pose of [...opsPoses.values()].sort((a, b) => a.robotId - b.robotId)) {
      const rec = opsRigs.get(pose.robotId);
      if (!rec) continue;
      const status: RobotStatus =
        pose.status === 'travel'
          ? 'travel'
          : pose.status === 'service'
            ? 'service'
            : pose.status === 'returning'
              ? 'return'
              : 'idle';
      const label =
        status === 'travel'
          ? `行驶中 · ${pose.taskLabel ?? '前往点位'}`
          : status === 'service'
            ? `${pose.taskLabel ?? '点位'} · 处置中`
            : status === 'return'
              ? '回场中 · 返回出发点'
              : '待命 · 等待调度派单';
      out.push({
        robotId: pose.robotId,
        campus: pose.campus,
        campusName: campusName.get(pose.campus) ?? pose.campus,
        color: `#${rec.colorHex.toString(16).padStart(6, '0')}`,
        status,
        target: pose.taskLabel,
        progress: pose.progress,
        returnProgress: 0,
        traveledM: 0,
        stopsDone: pose.doneCount,
        stopsTotal: pose.doneCount + (status === 'idle' ? 0 : 1),
        positionLabel: label,
        speedMps: pose.speedMps,
        yielding: false,
        lateralM: 0,
        teamNote: pose.taskLevel === null ? null : `调度任务 L${pose.taskLevel}`,
      });
    }
    return out;
  }

  /** 状态卡上的位置文案：起点 / 行驶中·校区→点 / 点·检查中 / 返回起点 / 已归位 */
  function positionLabel(pose: PlayerPose, name: string, depotLabel: string): string {
    if (!started) return `起点 · ${depotLabel}`;
    switch (pose.status) {
      case 'standby':
        return `待命 · ${depotLabel}`;
      case 'travel':
        return `行驶中 · ${name} → ${pose.target ?? '下一站'}`;
      case 'wait':
        return `${pose.target ?? '巡检点'} · 等待时间窗`;
      case 'service':
        return `${pose.target ?? '巡检点'} · 检查中`;
      case 'yield':
        return `让行中 · ${pose.target ?? '路口'}`;
      case 'return':
        return `返回起点 · ${depotLabel}`;
      case 'done':
        return `已归位 · ${depotLabel}`;
      default:
        return `${name} · ${pose.status}`;
    }
  }

  function hudState(): PatrolHudState {
    return {
      simTimeS: opsMode ? (opsSnap?.tS ?? 0) : simTimeS,
      makespanS: solution.makespanS,
      animationEndS,
      playing: opsMode ? opsRunning : playing,
      started: opsMode ? true : started,
      speedMultiplier: opsMode ? opsSpeed : speedMultiplier,
      k,
      feasible: solution.feasible,
      violations: solution.violations,
      hardViolations: solution.hardViolations,
      softViolations: solution.softViolations,
      selectionCount: selection.length,
      catalogSize: dataset.catalog.length,
      speedMps: dataset.config.fleet.speedMps,
      fps: Math.round(fpsAvg),
      hoveredPoint,
      followRobotId,
      opsDriven: opsMode,
      opsTimeS: opsMode ? (opsSnap?.tS ?? null) : null,
      opsRobotCount: opsMode ? opsRigs.size : 0,
      opsSnapshot: opsMode ? opsSnap : null,
      studentDensity,
      studentCount: studentLayer?.count ?? 0,
      studentTarget: studentCountOf(studentDensity),
      studentLoading,
      routePlanner,
      riskDemo,
      routeCompare: cloneRouteCompareState(routeCompare),
      tier,
      tierSource,
      pixelRatio,
      render: renderStats,
      renderer: rendererName,
      team: {
        conflicts: team.conflictsBefore.length,
        unresolved: team.conflictsAfter.length,
        minGapM: Number.isFinite(team.minGapM) ? team.minGapM : null,
        sidesteps: team.sidesteps.length,
        offRoad: team.sidesteps.filter((s2) => s2.offRoad).length,
        yields: team.yields.length,
        yieldS: team.yields.reduce((a, y) => a + y.stayS, 0),
        effortMaxS: effort.maxEffectiveS,
        effortSidestepS: effort.totalSidestepS,
      },
      robots: opsMode
        ? opsHudRobots()
        : players.map((p) => {
        const pose = playerPose(p, simTimeS);
        const name = campusName.get(p.route.campus) ?? p.route.campus;
        const ownYield = team.yields.find((y) => y.robotId === p.route.robotId);
        const ownShift = team.sidesteps.find((s2) => s2.robotId === p.route.robotId);
        return {
          robotId: p.route.robotId,
          campus: p.route.campus,
          campusName: name,
          color: `#${p.colorHex.toString(16).padStart(6, '0')}`,
          status: started ? pose.status : 'standby',
          target: started ? pose.target : null,
          progress: started ? pose.progress : 0,
          returnProgress: started ? pose.returnProgress : 0,
          traveledM: started ? pose.traveled : 0,
          stopsDone: started ? p.route.stops.filter((s) => simTimeS >= s.leaveS).length : 0,
          stopsTotal: p.route.stops.length,
          positionLabel: positionLabel(pose, name, p.route.depotLabel),
          speedMps: dataset.config.fleet.speedMps,
          yielding: Boolean(pose.yielding),
          lateralM: p.lateral,
          teamNote: ownYield
            ? `让行 ${ownYield.stayS.toFixed(1)} s · ${ownYield.reason}`
            : ownShift
              ? `横移 ${Math.abs(ownShift.lateralM).toFixed(1)} m 避开 #${ownShift.peerId + 1}${ownShift.offRoad ? '（踏路肩）' : ''}`
              : null,
        };
      }),
    };
  }

  // ---------- 交互：hover 巡检点 ----------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let pointerDirty = false;
  const onPointerMove = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    pointerDirty = true;
  };
  canvas.addEventListener('pointermove', onPointerMove);

  function updateHover() {
    if (!pointerDirty) return;
    pointerDirty = false;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(hoverTargets, false);
    const name = hits.length > 0 ? (hits[0].object.parent?.userData.pointName as string) ?? null : null;
    if (name !== hoveredPoint) {
      hoveredPoint = name;
      canvas.style.cursor = name ? 'pointer' : 'grab';
      emitState();
    }
  }

  let emitAccum = 0;
  function emitState() {
    if (stateCbs.size === 0) return;
    const snap = hudState();
    for (const cb of stateCbs) cb(snap);
  }

  // ---------- 主循环 ----------
  let raf = 0;
  let lastT = performance.now();
  let fpsAvg = 60;
  let labelAccum = 0;
  let perfAccum = 0;
  let renderStats: RenderStats = { calls: 0, triangles: 0, lines: 0, textures: 0, geometries: 0, programs: 0 };

  function frame() {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    const inst = 1 / Math.max(dt, 1e-4);
    fpsAvg = fpsAvg * 0.95 + inst * 0.05;

    if (opsMode) {
      // 调度台在线：位置完全由快照驱动，本地仿真不推进
      updateOpsRobots(dt);
      emitAccum += dt;
      if (emitAccum > 0.2) {
        emitAccum = 0;
        emitState();
      }
    } else if (playing) {
      simTimeS += dt * speedMultiplier;
      updateRobots(dt * speedMultiplier);
      emitAccum += dt;
      if (emitAccum > 0.2) {
        emitAccum = 0;
        emitState();
      }
      if (simTimeS > animationEndS + 1) {
        simTimeS = animationEndS;
        playing = false;
        emitState();
      }
    } else {
      updateRobots(0);
    }
    // 行人按真实时间走，不随巡检暂停：暂停的是机器狗，校园里的人是照常走的
    if (studentLayer) studentLayer.update(dt, dogPoints());
    updateHover();
    if (followRobotId !== null) updateFollowCamera(dt);
    else if (!focusAnim) controls.update();
    updateFocusAnimation();
    // 建筑名标签：10 Hz 更新（相机静止时也刷新，成本可忽略）
    labelAccum += dt;
    if (labelLayer && labelAccum > 0.1) {
      labelAccum = 0;
      labelLayer.update(camera, canvas.clientWidth || 1280, canvas.clientHeight || 720);
    }
    renderer.render(scene, camera);

    // renderer.info 计数器在每次 render 开头清零，所以必须在 render 之后读
    const info = renderer.info;
    renderStats = {
      calls: info.render.calls,
      triangles: info.render.triangles,
      lines: info.render.lines,
      textures: info.memory.textures,
      geometries: info.memory.geometries,
      programs: info.programs?.length ?? 0,
    };
    // 面板 2 Hz 刷新（暂停时也要活着，否则读数不更新）
    perfAccum += dt;
    if (perfAccum >= 0.5) {
      perfAccum = 0;
      emitState();
    }
  }

  function onResize() {
    const w = canvas.clientWidth || 1280;
    const h = canvas.clientHeight || 720;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  const ro = new ResizeObserver(onResize);
  ro.observe(canvas);
  onResize();

  buildPlayers();
  emitState();
  raf = requestAnimationFrame(frame);

  // 学生模型在空闲时预热：第一次切密度就不用等 3 MB 下载
  window.setTimeout(() => {
    if (!disposed && !studentTemplatesPromise) void ensureStudentTemplates();
  }, 3000);

  return {
    setK(next: number) {
      // 调度台接管期间，本地选点/犬数由调度台决定，忽略本地操作
      if (opsMode) return;
      k = next;
      // 换 K 后配额可能变小（K=4 北校 2 个 → K=3 只剩 1 个），按最近选择裁剪
      const trimmed = trimSelection(selection, dataset.catalog, selectionQuota(k));
      if (trimmed.length !== selection.length) {
        selection = trimmed;
        const resolved = resolvePatrolPoints(selection, dataset.catalog, dataset.graphs);
        points = resolved.points;
        pointsProblems = resolved.problems;
        applyMarkerSelection();
      }
      solveNow();
      simTimeS = 0;
      started = false;
      playing = false;
      buildPlayers();
      emitState();
    },
    setPlaying(p: boolean) {
      if (opsMode) return;
      // 已归位后再点播放：从头开始
      if (p && simTimeS >= animationEndS - 1e-6) simTimeS = 0;
      if (p) started = true;
      playing = p;
      emitState();
    },
    setSpeed(mult: number) {
      speedMultiplier = Math.max(1, Math.min(10, mult));
      emitState();
    },
    reset() {
      if (opsMode) return;
      simTimeS = 0;
      started = false;
      playing = false;
      buildPlayers();
      emitState();
    },
    startPatrol() {
      if (opsMode) return;
      simTimeS = 0;
      started = true;
      playing = true;
      emitState();
    },
    stopPatrol() {
      if (opsMode) return;
      playing = false;
      started = false;
      simTimeS = 0;
      emitState();
    },
    getCatalog() {
      return dataset.catalog;
    },
    getPointIndex() {
      return pointIndex;
    },
    focusPoint(id: string) {
      return focusOnPoint(id);
    },
    getSelection() {
      return [...selection];
    },
    setSelection(ids: string[]) {
      if (opsMode) return;
      applySelection(ids);
    },
    setRoutePlanner(mode: RoutePlannerMode) {
      if (opsMode) return;
      if (mode === routePlanner) return;
      routePlanner = mode;
      solveNow();
      simTimeS = 0;
      started = false;
      playing = false;
      buildPlayers();
      emitState();
    },
    setRiskDemo(on: boolean) {
      if (opsMode) return;
      if (on === riskDemo) return;
      riskDemo = on;
      solveNow();
      simTimeS = 0;
      started = false;
      playing = false;
      buildPlayers();
      emitState();
    },
    seek(t: number) {
      if (opsMode) return;
      simTimeS = Math.max(0, Math.min(animationEndS, t));
      started = true;
      updateRobots(0);
      emitState();
    },
    followRobot(robotId: number | null) {
      setFollow(robotId);
    },
    setLabelsVisible(visible: boolean) {
      labelLayer?.setVisible(visible);
    },
    setPatrolMarkersVisible(visible: boolean) {
      markerGroup.visible = visible;
    },
    onState(cb) {
      stateCbs.add(cb);
      cb(hudState());
      return () => {
        stateCbs.delete(cb);
      };
    },
    applyOpsSnapshot(snap: OpsSnapshot, meta?: OpsFollowMeta) {
      if (disposed) return;
      applyOps(snap, meta);
    },
    clearOps() {
      exitOps();
    },
    setStudentDensity(level: StudentDensity) {
      if (level === studentDensity && (level === 'none' || studentLayer)) return;
      studentDensity = level;
      if (level === 'none') {
        clearStudents();
        emitState();
        return;
      }
      emitState();
      void ensureStudentTemplates().then(() => {
        if (disposed || studentDensity !== level) return;
        rebuildStudents();
        emitState();
      });
    },
    dispose() {
      disposed = true;
      stateCbs.clear();
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerdown', onFocusInterrupt);
      canvas.removeEventListener('wheel', onFocusInterrupt);
      controls.dispose();
      scene.remove(focusRing);
      focusRing.geometry.dispose();
      focusRingMaterial.dispose();
      clearStudents();
      studentWalkNetwork = null;
      if (studentTemplates) {
        for (const tpl of studentTemplates.values()) {
          tpl.scene.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (!mesh.isMesh) return;
            mesh.geometry?.dispose();
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            mats.forEach((m) => m?.dispose());
          });
        }
        studentTemplates.clear();
      }
      for (const id of opsRigs.keys()) releaseOpsRig(id);
      clearOpsObstacles();
      scene.remove(opsObstacleGroup);
      clearRiskZones();
      scene.remove(riskZoneGroup);
      clearRoutes();
      labelLayer?.dispose();
      for (const g of [markerGroup, ...staticGroups]) {
        g.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh) {
            mesh.geometry?.dispose();
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            mats.forEach((m) => m?.dispose());
          }
          const sprite = o as THREE.Sprite;
          if (sprite.isSprite) sprite.material.map?.dispose();
        });
      }
      renderer.dispose();
      materials?.dispose();
      texturedVenues?.dispose();
      asphalt?.dispose();
    },
  };
}
