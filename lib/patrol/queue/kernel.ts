/**
 * 调度内核：事件生成 → 四级队列 → 派单 → 应急抢占 → 日志
 *
 * 这是阶段四的后端。它**不碰 DOM、不碰 THREE**，纯状态机 + 纯函数，
 * 因此可以在 node 里直接跑几千秒仿真做回归，也能被面板按任意倍速驱动。
 *
 * 时间模型（刻意做简单、可解释）：
 *   - 一台犬一次只执行一个任务：出发（按最短路行驶）→ 到达 → 处置 serviceS 秒 → 完成；
 *   - 行驶时间由 router 的最短路给出（m / 1.2 m/s），不是拍脑袋的固定值；
 *   - 每 tick 固定 0.5 s 仿真步长，倍速只影响「每秒真实时间推进多少仿真秒」，
 *     所以同一 seed 下 trace 可逐条复算。
 *
 * 抢占语义（报告 5.x 要用）：
 *   - 只抢**行驶段**，不抢**服务段**（服务视为临界区，保证处置原子性）；
 *   - 被抢的任务压进挂起栈，应急完成后 **LIFO 恢复**，并从当前所在节点重新算路；
 *   - 挂起栈上限 4 层，超限则降级为「插队排队」并记一条 violation。
 *
 * 等待任务入队时按本校区犬的当前/挂起/等待负载确定 assignedRobotId；
 * 每台犬只从自己的队列按「级别 → 截止 → 到达序」领单。应急可直接改派空闲犬或抢占行驶段，
 * 被挂起的犬恢复时从当前位置重新寻路，而不是回到原计划的旧路径。
 */

import type { CampusGraph, CampusKey, PatrolAgent, PatrolSelectablePoint } from '../types';
import type { DepotInfo } from '../catalog';
import { nodesToAnnotatedLine, shortestPath } from '../routes';
import { nodeCoords } from '../router';
import { buildNodeIndex, type NodeIndex } from '../node-index';
import {
  OBSTACLE_KIND_LABEL,
  affectedEdges,
  edgeKey,
  toObstacleView,
  type DynamicObstacle,
  type ObstacleKind,
  type ObstacleSpec,
  type ObstacleView,
} from '../obstacles';
import type { AvlTree } from '../avl';
import { ChainHashMap } from '../hash-table';
import { buildSubAreaTree, ownerMapOf, splitSubAreas } from '../subarea';
import type { SubArea, SubAreaOrderKey, SubAreaPoint } from '../subarea';
import { DedupWindow } from './dedup';
import { CAMPUS_ZH, LEVELS, MAX_LEVEL, classRate, levelMeta, mulberry32, sampleTemplate } from './events';
import { MultiLevelQueue } from './multi-level';
import { RingLog } from './ring-log';
import { PatrolHistory } from './history';
import { assignByHeap, type AssignDecision } from './assign';

export type TaskState = 'queued' | 'running' | 'suspended' | 'done';
export type RobotStatus = 'idle' | 'travel' | 'service' | 'returning';

export interface OpsTask {
  id: string;
  seq: number;
  pointId: string;
  pointName: string;
  campus: CampusKey;
  classId: string;
  classLabel: string;
  node: string;
  kind: string;
  kindLabel: string;
  /** 0..3，aging 会改 */
  level: number;
  releaseS: number;
  deadlineS: number;
  serviceS: number;
  preemptible: boolean;
  emergency: boolean;
  /** 去重命中次数（同一窗口内同点同类事件合并了几次） */
  dupCount: number;
  agedCount: number;
  state: TaskState;
  /** 实际执行/最近执行犬；等待时为 null */
  robotId: number | null;
  /** 入队时按本校区负载确定的预归属犬，派单只从该犬队列取 */
  assignedRobotId: number | null;
  startS: number | null;
  finishS: number | null;
  /** 从下达到真正开始处置的等待秒数 */
  waitS: number | null;
}

export interface OpsParams {
  /** aging 升一级所需的等待秒数 */
  agingS: number;
  /** 去重时间窗（秒） */
  dedupWindowS: number;
  /** 事件率整体倍率 */
  rateScale: number;
  /** 应急事件权重倍率（演示时调大能多看几次抢占） */
  emergencyScale: number;
  /**
   * 重复上报概率：同一处故障不会只报一次，多路传感器/多轮巡查会重复触发同一条报警。
   * 抽中「重复上报」时不再抽新类型，而是重复最近一条未完成任务 → 必然命中去重。
   * 这是让去重机制在演示里真的看得见的关键参数（0 = 关闭重复上报）。
   */
  dupChance: number;
  /** 挂起栈上限 */
  maxSuspend: number;
  /** 固定仿真步长（秒） */
  stepS: number;
  /**
   * 动态障碍自动流速率（次 / 仿真小时，三校区合计）。
   * 独立随机流、独立口径，不乘 rateScale 数值；仅当 rateScale > 0 时启用
   * （rateScale: 0 是既有测试「关闭全部自动事件」的约定）。
   */
  obstacleRatePerHour: number;
  /** 动态障碍圈半径（米） */
  obstacleRadiusM: number;
  /** 动态障碍持续时间（秒），到 endS 自动失效 */
  obstacleDurationS: number;
  /**
   * 子区域分配开关：开启后每校区巡检点按 (x,z,id) 顺序统计 AVL 按秩均分给本校区犬，
   * 派单（含应急）按片区归属走，投放/回收/重置一刀重分。
   * 默认 false 保持既有负载均衡派单与旧复算逐位不变；调度台演示页默认开启。
   */
  subareaAssign: boolean;
  /**
   * 堆评分分配开关：开启后本校区等待任务先用堆排序按优先级排好，再按
   * 距离 / 在途负载 / 片区归属 / 优先级 评分用最大堆选犬。
   * 默认 false 保持旧派单逐位不变；调度台演示页显式开启。
   */
  heapAssign: boolean;
}

export const OPS_DEFAULTS: OpsParams = {
  /**
   * aging 周期 600 s：比典型等待（1~3 分钟）长，才不至于一上来就把 L2/L3 全冲成 L1。
   * 早期取 60 s，实测一小时仿真后队列只剩 L1 一级，四级队列形同虚设。
   */
  agingS: 600,
  /** 同一故障被多头上报的合并窗口，15 分钟 */
  dedupWindowS: 900,
  rateScale: 2,
  emergencyScale: 1.5,
  dupChance: 0.25,
  maxSuspend: 4,
  stepS: 0.5,
  /** 自动障碍流默认 1.5 次/时（三校区合计），独立口径、与 9.74 件/时点位事件隔离 */
  obstacleRatePerHour: 1.5,
  /** 动态障碍圈半径 25 m */
  obstacleRadiusM: 25,
  /** 动态障碍持续 300 s 后自动失效 */
  obstacleDurationS: 300,
  /** 子区域分配默认关闭（旧行为逐位不变）；调度台演示页构造时显式开启 */
  subareaAssign: false,
  /** 堆评分分配默认关闭（旧派单/旧日志/旧指纹逐位不变）；调度台演示页构造时显式开启 */
  heapAssign: false,
};

export interface TraceEvent {
  seq: number;
  atS: number;
  kind: string;
  detail: string;
  campus?: CampusKey;
  taskId?: string;
  robotId?: number;
  level?: number;
}

export interface OpsMetrics {
  /** 抽中并尝试生成的事件数（含被去重合并的） */
  drawn: number;
  /** 真正新建的任务数 */
  generated: number;
  deduped: number;
  dispatched: number;
  done: number;
  preempted: number;
  suspended: number;
  resumed: number;
  aged: number;
  /** 派工时已超过最晚开始时间（SLA 违约）的任务数 */
  slaMiss: number;
  violations: number;
  /** 动态障碍生成次数 */
  obstaclesSpawned: number;
  /** 动态障碍到期解除次数 */
  obstaclesExpired: number;
  /** 因动态障碍临时封边而改道的犬次数 */
  obstacleReroutes: number;
  /** 故障下线次数（faultRobot 成功一次加 1） */
  faults: number;
  /** 各校区抽中事件数（北校应最多） */
  byCampus: Record<CampusKey, number>;
  /** 各校区按级别的任务数 */
  byLevel: number[];
  queueDepth: number;
  levelSizes: number[];
  avgWaitS: number;
  maxWaitS: number;
  /** 犬的累计忙碌秒数 */
  busyS: number;
}

export interface QueueTaskView {
  id: string;
  pointName: string;
  campus: CampusKey;
  campusName: string;
  classLabel: string;
  kindLabel: string;
  level: number;
  levelLabel: string;
  levelColor: string;
  waitS: number;
  /** 距最晚开始还有多少秒（负数 = 已超期） */
  remainS: number;
  dupCount: number;
  agedCount: number;
  assignedRobotId: number | null;
}

export interface RobotView {
  id: number;
  campus: CampusKey;
  campusName: string;
  status: RobotStatus;
  statusLabel: string;
  taskLabel: string | null;
  taskLevel: number | null;
  taskLevelLabel: string | null;
  /** 行驶进度 0..1 */
  progress: number;
  remainS: number;
  suspendedCount: number;
  suspendedLabels: string[];
  doneCount: number;
  travelM: number;
  /**
   * 当前行驶路段（status='travel' 或 'returning' 时有值）。
   * path 是米制折线（[x, z]，可直接喂给三维场景），已按快照拷贝，外部改动不会污染内核。
   */
  leg: OpsRobotLeg | null;
  /** 犬当前所在/停留的图节点与坐标（待命、处置中、挂起都取这里） */
  node: string;
  pos: [number, number];
  /** 所属出发点复合键 `${campus}:${id}` */
  depotId: string;
  /** 身体是否正停在自己的出发点上（idle 且 node==depotNode）——占槽判定 */
  atDepot: boolean;
  /** 回场停稳时刻（溢出回收按它排序）；出任务后为 null */
  returnedAtS: number | null;
  /** 当前任务（无任务时全为 null），供地图页显示「在处置什么」 */
  taskId: string | null;
  taskKind: string | null;
  taskPointId: string | null;
  taskPointNode: string | null;
  taskReleaseS: number | null;
  taskStartS: number | null;
  /** 地图任务队列：当前执行、挂起待恢复、等待执行完整列出 */
  currentTask: QueueTaskView | null;
  suspendedTasks: QueueTaskView[];
  waitingTasks: QueueTaskView[];
}

/** 行驶路段快照：跨页面同步时地图侧只需这一份几何，不必自己再跑 Dijkstra */
export interface OpsRobotLeg {
  from: string;
  to: string;
  path: [number, number][];
  lengthM: number;
  /** 0..1 */
  progress: number;
}

/** 出发点槽位视图：占槽 = 狗的身体停在该口（idle 且 node==depotNode） */
export interface DepotSlotView {
  /** 复合键 `${campus}:${id}` */
  depotId: string;
  campus: CampusKey;
  label: string;
  node: string;
  /** 停在该口的犬 id，按 returnedAtS 升序（最早的在前） */
  parked: number[];
  /** 该口出身但此刻在外的犬 id（出任务/处置/回场途中） */
  away: number[];
  /** 当前没有狗停着才允许投放 */
  canDeploy: boolean;
}

/** 子区域视图（纯 JSON 拷贝）：每台犬负责的连续秩区间与点位名 */
export interface SubAreaView {
  campus: CampusKey;
  robotId: number;
  fromRank: number;
  toRank: number;
  pointCount: number;
  pointIds: string[];
  pointNames: string[];
}

/** 单个候选犬的评分视图（非有限分数/距离写成 null，保证快照纯 JSON 往返一致） */
export interface AssignCandidateView {
  robotId: number;
  score: number | null;
  distM: number | null;
  load: number;
  owner: boolean;
}

/** 单条等待任务的分配视图：最近一次堆评分决策与候选 */
export interface AssignTaskView {
  taskId: string;
  pointName: string;
  campus: CampusKey;
  level: number;
  assignedRobotId: number | null;
  score: number | null;
  candidates: AssignCandidateView[];
}

/** 多机任务分配面板视图 */
export interface AssignBoardView {
  strategy: 'load' | 'subarea' | 'heap';
  totalQueued: number;
  faults: number;
  tasks: AssignTaskView[];
}

export interface OpsSnapshot {
  tS: number;
  /** 快照序号：地图侧用它丢弃乱序消息 */
  seq: number;
  params: OpsParams;
  /** 4 个出发点的槽位状态（投放面板数据源） */
  depots: DepotSlotView[];
  levels: Array<{
    level: number;
    label: string;
    short: string;
    color: string;
    slaS: number;
    hint: string;
    tasks: QueueTaskView[];
  }>;
  robots: RobotView[];
  /** 当前活跃动态障碍（按 seq 升序；每次快照拷贝出的纯 JSON 视图） */
  obstacles: ObstacleView[];
  /**
   * 当前子区域分配（campus 顺序 north→south→east，同校区按 robotId 升序）。
   * subareaAssign=false 或无犬校区为空；每次快照均为独立拷贝，外部改动不污染内核。
   */
  subareas: SubAreaView[];
  /** 多机任务分配板（等待任务前 12 条 + 最近一次评分与候选；纯 JSON 拷贝） */
  assignBoard: AssignBoardView;
  metrics: OpsMetrics;
  trace: TraceEvent[];
}

interface RobotState {
  id: number;
  campus: CampusKey;
  depotNode: string;
  /** 出发点复合键 `${campus}:${id}` */
  depotId: string;
  node: string;
  /** 回场停稳时刻；出任务时清 null（溢出回收按它排序，留最早的） */
  returnedAtS: number | null;
  status: RobotStatus;
  task: OpsTask | null;
  travelStartS: number;
  travelDurS: number;
  arriveAtS: number;
  serviceEndS: number;
  suspended: Array<{ task: OpsTask; node: string }>;
  doneCount: number;
  travelM: number;
  busyS: number;
  /** 当前这一段行驶的起终点节点与折线（快照用；preempt 时会被整体替换） */
  legFrom: string;
  legTo: string;
  legPath: [number, number][];
  legLenM: number;
  /** 本段的节点序列与逐节点累积弧长（被抢占时要按当前弧长切到「下一个节点」重新算路） */
  legNodes: Array<string | null>;
  legCum: number[];
}

export interface OpsKernelOptions {
  graphs: Record<CampusKey, CampusGraph>;
  /** 参与事件生成的巡检点（通常是 60 个可达候选点） */
  points: PatrolSelectablePoint[];
  agents: PatrolAgent[];
  speedMps: number;
  serviceS: number;
  seed: number;
  params?: Partial<OpsParams>;
  /** 出发点配置（ops-data/catalog 传入）；不传时按 robots 的 depotId 聚合兜底 */
  depots?: Record<CampusKey, DepotInfo[]>;
}

const STATUS_ZH: Record<RobotStatus, string> = {
  idle: '待命',
  travel: '行驶',
  service: '处置中',
  returning: '回场中',
};

/** 校区固定输出顺序（快照 subareas / 片区重算） */
const CAMPUS_ORDER: CampusKey[] = ['north', 'south', 'east'];

/** 一段路的几何 + 时间（缓存在 travelCache 里，只读） */
interface LegInfo {
  s: number;
  m: number;
  /** 逻辑起点节点（被抢占后接续时为「前方最近节点」） */
  from: string;
  path: [number, number][];
  /** 与 path 等长；被抢占接续时首点为 null（不是节点） */
  nodes: Array<string | null>;
  /** 与 path 等长的累积弧长（米） */
  cum: number[];
}

/** 行驶中被抢占时，犬此刻的位置与前方最近节点 */
interface TravelOrigin {
  pos: [number, number];
  nextNode: string;
  toNextM: number;
}

/** 折线的逐点累积弧长，首项 0 */
function cumulative(path: [number, number][]): number[] {
  const cum: number[] = [0];
  for (let i = 1; i < path.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  }
  return cum;
}

/** 折线上按弧长取点（进度 0..1）；points 为空时返回 null，调用方兜底 */
function pointAtRatio(path: [number, number][], cum: number[], ratio: number): [number, number] | null {
  if (path.length === 0) return null;
  if (path.length === 1 || cum.length !== path.length) return [path[0][0], path[0][1]];
  const total = cum[cum.length - 1];
  if (!(total > 1e-9)) return [path[0][0], path[0][1]];
  const target = Math.max(0, Math.min(1, ratio)) * total;
  let lo = 0;
  let hi = cum.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= target) lo = mid;
    else hi = mid;
  }
  const seg = cum[hi] - cum[lo];
  const u = seg > 1e-9 ? Math.max(0, Math.min(1, (target - cum[lo]) / seg)) : 0;
  const a = path[lo];
  const b = path[hi];
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}

/** 日志里的坐标格式化：整数原样，其余保留 1 位小数 */
function fmtCoord(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

export class OpsKernel {
  private readonly graphs: Record<CampusKey, CampusGraph>;
  private readonly points: PatrolSelectablePoint[];
  /** 点位编号 → 点位对象（哈希直查，替代 injectTask / flushDupReports 的数组 find） */
  private readonly pointIndex: ChainHashMap<string, PatrolSelectablePoint>;
  private readonly speedMps: number;
  private readonly serviceS: number;
  private params: OpsParams;
  private rand: () => number;
  private seed: number;

  private tS = 0;
  private taskSeq = 0;
  private snapSeq = 0;
  private queue = new MultiLevelQueue<OpsTask>();
  private dedup: DedupWindow;
  /** 巡检历史索引（时间 + 点位 B+ 树）：旁路记录，不改变环形日志内容 */
  private readonly history = new PatrolHistory();
  private log = new RingLog<TraceEvent>(4096, (rec) => {
    const task = rec.taskId !== undefined ? this.tasks.get(rec.taskId) : undefined;
    this.history.push(rec, task);
  });
  private tasks = new Map<string, OpsTask>();
  /** 堆评分分配最近一次决策（按 taskId；任务离开队列后由 assignQueued 清理） */
  private lastDecisions = new Map<string, AssignDecision>();
  /** 每个点位最近一条任务（重复上报时复用它的类型/级别） */
  private lastByPoint = new Map<string, OpsTask>();
  /** 待触发的重复上报（同一故障被其他传感器/巡查复报） */
  private dupQueue: Array<{ atS: number; pointId: string; kind: string; label: string; level: number }> = [];
  private robots: RobotState[];
  /** 出发点配置：投放/回收/槽位快照的数据源 */
  private readonly depotConfigs: Record<CampusKey, DepotInfo[]> | null;
  /** 初始编成（reset 时按它重建，默认 4 只全满） */
  private readonly initialAgents: PatrolAgent[];
  /** 投放犬的递增编号：初始 4 只占 0..3，新投从 4 起 */
  private nextRobotId = 4;
  private travelCache = new Map<string, LegInfo>();
  /** 三校区节点坐标索引（AVL）：构造时建一次，永久封路不变故不做运行时重建 */
  private readonly nodeIndexes: Record<CampusKey, NodeIndex>;
  /** 三校区点位顺序统计 AVL（(x,z,id) 键）：点集静态，构造时建一次，供按秩切分 */
  private readonly subAreaTrees: Record<CampusKey, AvlTree<SubAreaOrderKey, SubAreaPoint>>;
  /** 各校区当前片区与点位归属（subareaAssign=false 时清空） */
  private subareas: Record<CampusKey, SubArea[]> = { north: [], south: [], east: [] };
  private subAreaOwner: Record<CampusKey, Map<string, number>> = {
    north: new Map(),
    south: new Map(),
    east: new Map(),
  };
  /** 动态障碍独立随机流：绝不用 this.rand，保证点位事件序列与改前逐位一致 */
  private obstacleRand: () => number;
  private obstacles: DynamicObstacle[] = [];
  private obstacleSeq = 0;
  /** 各校区当前临时封边集合（键为无向 edgeKey；按校区隔离，避免跨校区重名节点撞键） */
  private dynamicBlocked: Record<CampusKey, Set<string>> = {
    north: new Set(),
    south: new Set(),
    east: new Set(),
  };
  /** routingGraph 浅拷贝视图缓存（动态封边集合变化时清空） */
  private routingCache = new Map<CampusKey, CampusGraph>();
  private metrics: OpsMetrics;
  private waitSumS = 0;
  private waitCount = 0;
  private lastMaintainS = 0;

  constructor(opts: OpsKernelOptions) {
    this.graphs = opts.graphs;
    this.points = opts.points.filter((p) => p.reachable && !Number.isNaN(p.distFromDepotM));
    this.pointIndex = new ChainHashMap<string, PatrolSelectablePoint>();
    for (const p of this.points) this.pointIndex.set(p.id, p);
    this.speedMps = opts.speedMps;
    this.serviceS = opts.serviceS;
    this.params = { ...OPS_DEFAULTS, ...opts.params };
    this.seed = opts.seed >>> 0;
    this.rand = mulberry32(this.seed);
    // 障碍流用独立随机流（seed 派生），不推进 this.rand，点位事件流序列不受影响
    this.obstacleRand = mulberry32((this.seed ^ 0x9e3779b9) >>> 0);
    this.nodeIndexes = {
      north: buildNodeIndex(opts.graphs.north),
      south: buildNodeIndex(opts.graphs.south),
      east: buildNodeIndex(opts.graphs.east),
    };
    const subAreaTrees = {} as Record<CampusKey, AvlTree<SubAreaOrderKey, SubAreaPoint>>;
    for (const campus of CAMPUS_ORDER) {
      const coords = nodeCoords(this.graphs[campus]);
      const pts: SubAreaPoint[] = [];
      for (const pt of this.points) {
        if (pt.campus !== campus) continue;
        const c = coords.get(pt.graphNode);
        const x = c ? c[0] : pt.marker[0];
        const z = c ? c[1] : pt.marker[1];
        pts.push({ id: pt.id, name: pt.name, x, z });
      }
      subAreaTrees[campus] = buildSubAreaTree(pts);
    }
    this.subAreaTrees = subAreaTrees;
    this.dedup = new DedupWindow(this.params.dedupWindowS);
    this.depotConfigs = opts.depots ?? null;
    this.initialAgents = opts.agents;
    this.robots = opts.agents.map((a) => this.makeRobot(a));
    this.nextRobotId = this.robots.reduce((mx, r) => Math.max(mx, r.id + 1), 4);
    this.metrics = this.emptyMetrics();
    this.log.push({ atS: 0, kind: 'boot', detail: `内核启动：seed=${this.seed}，${this.robots.length} 台犬，${this.points.length} 个点位` });
    this.recomputeAllSubAreas();
  }

  /* ─────────────── 对外接口 ─────────────── */

  get timeS(): number {
    return this.tS;
  }

  get paramsView(): OpsParams {
    return { ...this.params };
  }

  /**
   * 推进仿真（内部按固定步长切分，保证同 seed 可复算）。
   * 单次最多推进 24 h——不是截断，而是把面板误传的大数值挡在门外；
   * 早期版本直接 `min(seconds, 3600)` 静默丢时间，6 小时仿真只跑了 1 小时，
   * 让「事件数」类断言全部失真。
   */
  advance(seconds: number): void {
    if (!(seconds > 0)) return;
    let left = Math.min(seconds, 24 * 3600);
    const step = Math.max(0.1, this.params.stepS);
    while (left > 1e-9) {
      const dt = Math.min(step, left);
      this.step(dt);
      left -= dt;
    }
  }

  /** 手动注入一次事件（演示用）：不给 pointId 时随机挑一个可达点 */
  inject(pointId?: string, forceEmergency = true): OpsTask | null {
    const pool = this.points.filter((p) => !pointId || p.id === pointId);
    if (pool.length === 0) return null;
    const pt = pool[Math.floor(this.rand() * pool.length)];
    if (forceEmergency) return this.injectTask(pt.id, 0, '手动注入应急');
    const tpl = sampleTemplate(pt.classId, this.rand(), this.params.emergencyScale);
    return this.createTask(pt, tpl, this.tS, 'inject');
  }

  /** 指定点位与级别插入一条任务（面板「注入应急」与测试共用同一条路径） */
  injectTask(pointId: string, level: number, label = '手动插入'): OpsTask | null {
    const pt = this.pointIndex.get(pointId);
    if (!pt) return null;
    return this.createTask(pt, { kind: 'manual', label, level }, this.tS, 'inject');
  }

  /**
   * 手动注入动态障碍（测试/演示用）：显式给定校区与圆心。
   * radiusM/durationS 缺省取当前参数，kind 缺省 'construction'；内部走 addObstacle，
   * startS = 当前仿真时刻。不消耗 obstacleRand（不影响自动障碍流序列）。
   * 校区无效（或坐标非有限）返回 null。
   */
  injectObstacle(spec: ObstacleSpec): ObstacleView | null {
    if (!spec) return null;
    if (spec.campus !== 'north' && spec.campus !== 'south' && spec.campus !== 'east') return null;
    if (!this.graphs[spec.campus] || !this.nodeIndexes[spec.campus]) return null;
    if (!Number.isFinite(spec.x) || !Number.isFinite(spec.z)) return null;
    const obstacle = this.addObstacle(this.tS, {
      campus: spec.campus,
      x: spec.x,
      z: spec.z,
      radiusM: spec.radiusM ?? this.params.obstacleRadiusM,
      durationS: spec.durationS ?? this.params.obstacleDurationS,
      kind: spec.kind ?? 'construction',
    });
    return toObstacleView(obstacle);
  }

  setParams(patch: Partial<OpsParams>): void {
    const prevSubarea = this.params.subareaAssign;
    const prevHeap = this.params.heapAssign;
    this.params = { ...this.params, ...patch };
    this.dedup = new DedupWindow(this.params.dedupWindowS);
    if (prevSubarea !== this.params.subareaAssign) this.recomputeAllSubAreas();
    if (prevHeap !== this.params.heapAssign) {
      this.log.push({
        atS: this.tS,
        kind: 'strategy',
        detail: this.params.heapAssign
          ? '派单策略切换：堆评分分配 开（高优先级任务先分配；按 距离 / 在途负载 / 片区归属 / 优先级 评分选犬）'
          : '派单策略切换：堆评分分配 关（回到 片区归属 / 负载均衡 派单）',
      });
      if (this.params.heapAssign) this.assignAllQueued();
      else this.resetLegacyAssignments();
    } else if (prevSubarea !== this.params.subareaAssign && this.params.heapAssign) {
      // 片区重算会按 owner 改一遍等待任务，需要按堆评分重算回来
      this.assignAllQueued();
    }
  }

  /**
   * 手动投放：该口当前没有狗停着（空闲）才能投。
   * 新狗从该口节点出现、立即可被派单；不重建内核、不动仿真时钟与队列日志。
   * 返回新犬视图；口上有狗停着或 depotId 无效时返回 null。
   */
  deployAt(depotId: string): RobotView | null {
    const depot = this.findDepot(depotId);
    if (!depot) return null;
    if (this.parkedAt(depotId).length > 0) return null;
    const agent: PatrolAgent = {
      robotId: this.nextRobotId++,
      campus: depot.campus,
      depotNode: depot.node,
      depotLabel: depot.label,
      depotId,
    };
    const r = this.makeRobot(agent);
    r.returnedAtS = this.tS;
    this.robots.push(r);
    this.log.push({
      atS: this.tS,
      kind: 'deploy',
      robotId: r.id,
      campus: r.campus,
      detail: `#${r.id + 1} 投放于 ${depot.label}（${depotId}），待命可派单`,
    });
    this.autoRecallOverflow();
    if (this.params.subareaAssign) this.recomputeSubAreas(r.campus);
    if (this.params.heapAssign) this.assignQueued(r.campus);
    else if (!this.params.subareaAssign) this.reassignOrphans(r.campus);
    return this.robotView(r, this.tS, this.queue.toArray());
  }

  /** 新犬入场后，把本校区公共池里的无主等待任务按负载分给它（否则空校区投狗领不到单） */
  private reassignOrphans(campus: CampusKey): void {
    for (const t of this.queue.toArray()) {
      if (t.campus === campus && t.assignedRobotId === null) this.assignWaitingTask(t);
    }
  }

  /** 片区重算：严格按 campus 顺序 north→south→east（subareaAssign=false 时只清空） */
  private recomputeAllSubAreas(): void {
    for (const campus of CAMPUS_ORDER) this.recomputeSubAreas(campus);
  }

  /**
   * 一刀重分配：按当前该校区犬 id 升序，把点位树按秩均分给它们，并把队列里
   * 该校区尚未开始的等待任务统一改成新归属（正在执行/挂起/服务中的任务一律不动）。
   */
  private recomputeSubAreas(campus: CampusKey): void {
    if (!this.params.subareaAssign) {
      this.subareas[campus] = [];
      this.subAreaOwner[campus] = new Map();
      return;
    }
    const dogIds = this.robots.filter((r) => r.campus === campus).map((r) => r.id);
    const areas = splitSubAreas(this.subAreaTrees[campus], campus, dogIds);
    const owner = ownerMapOf(areas);
    this.subareas[campus] = areas;
    this.subAreaOwner[campus] = owner;
    for (const t of this.queue.toArray()) {
      if (t.campus !== campus || t.state !== 'queued') continue;
      t.assignedRobotId = owner.get(t.pointId) ?? null;
    }
    const totalPoints = this.subAreaTrees[campus].size;
    const detail =
      areas.length === 0
        ? `${CAMPUS_ZH[campus]}子区域重分：0 台犬，${totalPoints} 点暂无片区归属`
        : `${CAMPUS_ZH[campus]}子区域重分：${areas.length} 台犬按秩切分 ${totalPoints} 点 → ${areas
            .map((a) => `#${a.robotId + 1} ${a.pointCount} 点`)
            .join(' / ')}`;
    this.log.push({ atS: this.tS, kind: 'subarea', campus, detail });
  }

  /**
   * 手动回收：只收「身体停在该口」的狗，收掉回场最晚的那一只。
   * 正在出任务（travel/service/returning）的狗不可回收；没有停着的狗返回 null。
   */
  recallAt(depotId: string): number | null {
    const parked = this.parkedAt(depotId);
    if (parked.length === 0) return null;
    const victim = parked[parked.length - 1];
    this.removeRobot(victim, '手动回收');
    return victim.id;
  }

  /**
   * 溢出自动回收：同一口停着 ≥2 只空闲狗时，收掉后来的、留最早的（按 returnedAtS 升序）。
   * 忙碌狗不参与。在 returning 到达与 deployAt 之后各跑一次。
   */
  autoRecallOverflow(): void {
    const byDepot = new Map<string, RobotState[]>();
    for (const r of this.robots) {
      if (!this.isParked(r)) continue;
      const list = byDepot.get(r.depotId) ?? [];
      list.push(r);
      byDepot.set(r.depotId, list);
    }
    for (const [depotId, list] of byDepot) {
      if (list.length < 2) continue;
      list.sort((a, b) => (a.returnedAtS ?? 0) - (b.returnedAtS ?? 0) || a.id - b.id);
      for (const victim of list.slice(1)) {
        this.removeRobot(victim, `溢出自动回收（${depotId} 停驻 ${list.length} 只，留最早 #${list[0].id + 1}）`);
      }
    }
  }

  /**
   * 模拟犬只故障下线：把当前任务与挂起帧退回队列（普通等待任务，不触发二次抢占），
   * 从编成里移除该犬并按当前派单策略重排；找不到该犬返回 false 且不改任何状态与指标。
   */
  faultRobot(robotId: number, reason = '模拟故障'): boolean {
    const idx = this.robots.findIndex((r) => r.id === robotId);
    if (idx < 0) return false;
    const r = this.robots[idx];
    const requeued: OpsTask[] = [];
    if (r.task) requeued.push(r.task);
    for (const frame of r.suspended) requeued.push(frame.task);
    for (const task of requeued) {
      task.state = 'queued';
      task.robotId = null;
      task.assignedRobotId = null;
      task.startS = null;
      this.queue.push(task);
    }
    r.task = null;
    r.suspended = [];
    this.robots.splice(idx, 1);
    this.metrics.faults += 1;
    let detail = `#${r.id + 1} 故障下线（${reason}），退回队列 ${requeued.length} 条`;
    if (requeued.length > 0) detail += `：${requeued.map((t) => t.id).join('、')}`;
    this.log.push({
      atS: this.tS,
      kind: 'fault',
      robotId: r.id,
      campus: r.campus,
      detail,
    });
    this.reassignAfterRosterChange(r.campus, r.id);
    return true;
  }

  reset(seed = this.seed): void {
    this.seed = seed >>> 0;
    this.rand = mulberry32(this.seed);
    this.obstacleRand = mulberry32((this.seed ^ 0x9e3779b9) >>> 0);
    this.tS = 0;
    this.taskSeq = 0;
    this.snapSeq = 0;
    this.obstacleSeq = 0;
    this.obstacles = [];
    this.dynamicBlocked = { north: new Set(), south: new Set(), east: new Set() };
    this.routingCache.clear();
    this.travelCache.clear();
    this.queue.clear();
    this.dedup.clear();
    this.log.clear();
    this.history.clear();
    this.lastDecisions.clear();
    this.tasks.clear();
    this.waitSumS = 0;
    this.waitCount = 0;
    this.lastMaintainS = 0;
    this.metrics = this.emptyMetrics();
    this.robots = this.initialAgents.map((a) => this.makeRobot(a));
    this.nextRobotId = this.robots.reduce((mx, r) => Math.max(mx, r.id + 1), 4);
    this.log.push({ atS: 0, kind: 'boot', detail: `内核重置：seed=${this.seed}` });
    this.subareas = { north: [], south: [], east: [] };
    this.subAreaOwner = { north: new Map(), south: new Map(), east: new Map() };
    this.recomputeAllSubAreas();
  }

  snapshot(): OpsSnapshot {
    const t = this.tS;
    const queued = this.queue.toArray();
    this.snapSeq++;
    const strategy: AssignBoardView['strategy'] = this.params.heapAssign
      ? 'heap'
      : this.params.subareaAssign
        ? 'subarea'
        : 'load';
    const assignTasks: AssignTaskView[] = queued.slice(0, 12).map((task) => {
      const decision = this.lastDecisions.get(task.id);
      const candidates: AssignCandidateView[] = decision
        ? decision.candidates.map((c) => ({
            robotId: c.robotId,
            score: Number.isFinite(c.score) ? c.score : null,
            distM: Number.isFinite(c.distM) ? c.distM : null,
            load: c.load,
            owner: c.owner,
          }))
        : [];
      return {
        taskId: task.id,
        pointName: task.pointName,
        campus: task.campus,
        level: task.level,
        assignedRobotId: task.assignedRobotId,
        score: decision && Number.isFinite(decision.score) ? decision.score : null,
        candidates,
      };
    });
    return {
      tS: t,
      seq: this.snapSeq,
      params: { ...this.params },
      depots: this.depotViews(),
      levels: LEVELS.map((meta) => ({
        level: meta.level,
        label: meta.label,
        short: meta.short,
        color: meta.color,
        slaS: meta.slaS,
        hint: meta.hint,
        tasks: queued.filter((x) => x.level === meta.level).map((x) => this.taskView(x, t)),
      })),
      robots: this.robots.map((r) => this.robotView(r, t, queued)),
      obstacles: this.obstacles
        .slice()
        .sort((a, b) => a.seq - b.seq)
        .map((o) => toObstacleView(o)),
      subareas: this.subareaViews(),
      assignBoard: {
        strategy,
        totalQueued: queued.length,
        faults: this.metrics.faults,
        tasks: assignTasks,
      },
      metrics: {
        ...this.metrics,
        queueDepth: this.queue.size,
        levelSizes: this.queue.levelSizes(),
        busyS: this.robots.reduce((a, r) => a + r.busyS, 0),
        avgWaitS: this.waitCount > 0 ? this.waitSumS / this.waitCount : 0,
      },
      trace: this.log.latest(160),
    };
  }

  traceJsonl(): string {
    return this.log.toJSONL();
  }

  traceAll(): TraceEvent[] {
    return this.log.toArray();
  }

  historyIndex(): PatrolHistory {
    return this.history;
  }

  /* ─────────────── 每步推进 ─────────────── */

  private step(dt: number): void {
    const prev = this.tS;
    this.tS = prev + dt;
    this.resolveCompletions(this.tS);
    this.expireObstacles(this.tS);
    this.generate(prev, dt);
    this.flushDupReports(this.tS);
    const agedCampuses = new Set<CampusKey>();
    for (const a of this.queue.ageAll(this.tS, this.params.agingS)) {
      this.metrics.aged++;
      const agedTask = this.tasks.get(a.id);
      if (agedTask) agedCampuses.add(agedTask.campus);
      this.log.push({
        atS: this.tS,
        kind: 'age',
        taskId: a.id,
        level: a.to,
        detail: `${a.id} 等待过久：L${a.from} → L${a.to}（aging ${this.params.agingS}s）`,
      });
    }
    if (this.params.heapAssign) {
      for (const campus of agedCampuses) this.assignQueued(campus);
    }
    this.maybeSpawnObstacle(prev, dt);
    this.dispatchIdle(this.tS);
    // 周期维护：清过期去重记录 + 回收已完成任务（长跑不涨内存）
    if (this.tS - this.lastMaintainS >= 300) {
      this.lastMaintainS = this.tS;
      this.dedup.prune(this.tS);
      this.pruneTasks();
    }
  }

  /** 已完成任务只留最近 800 条，其余从索引里删掉（trace 里仍有记录） */
  private pruneTasks(): void {
    if (this.tasks.size <= 2000) return;
    const done = [...this.tasks.values()].filter((t) => t.state === 'done').sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < done.length - 800; i++) this.tasks.delete(done[i].id);
  }

  /** 到达 → 开始处置 → 处置结束 → 回场停稳（同一步内可能连跳多级，故用循环收敛） */
  private resolveCompletions(now: number): void {
    for (let guard = 0; guard < 8; guard++) {
      let changed = false;
      for (const r of this.robots) {
        if (r.status === 'returning' && now >= r.arriveAtS) {
          r.status = 'idle';
          r.node = r.depotNode;
          r.returnedAtS = now;
          r.travelStartS = 0;
          r.travelDurS = 0;
          r.arriveAtS = 0;
          r.legFrom = r.depotNode;
          r.legTo = r.depotNode;
          r.legPath = [];
          r.legLenM = 0;
          r.legNodes = [r.depotNode];
          r.legCum = [0];
          this.log.push({
            atS: now,
            kind: 'returned',
            robotId: r.id,
            campus: r.campus,
            detail: `#${r.id + 1} 回场停稳于出发点（${r.depotId}），待命可派单/可回收`,
          });
          this.autoRecallOverflow();
          changed = true;
          if (this.params.heapAssign) this.assignQueued(r.campus);
        }
      }
      for (const r of this.robots) {
        if (r.status === 'travel' && now >= r.arriveAtS) {
          r.status = 'service';
          r.serviceEndS = r.arriveAtS + (r.task?.serviceS ?? this.serviceS);
          if (r.task) {
            this.log.push({
              atS: r.arriveAtS,
              kind: 'arrive',
              taskId: r.task.id,
              robotId: r.id,
              campus: r.campus,
              detail: `#${r.id + 1} 到达 ${r.task.pointName}，开始处置`,
            });
          }
          changed = true;
        }
      }
      for (const r of this.robots) {
        if (r.status === 'service' && now >= r.serviceEndS) {
          this.finish(r);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  private finish(r: RobotState): void {
    const task = r.task;
    if (!task) {
      r.status = 'idle';
      return;
    }
    const endS = r.serviceEndS;
    task.state = 'done';
    task.finishS = endS;
    r.node = task.node;
    r.legFrom = task.node;
    r.legTo = task.node;
    r.legPath = [];
    r.legNodes = [task.node];
    r.legCum = [0];
    r.legLenM = 0;
    r.doneCount++;
    r.busyS += Math.max(0, endS - (task.startS ?? endS));
    r.task = null;
    r.status = 'idle';
    this.metrics.done++;
    this.log.push({
      atS: endS,
      kind: 'done',
      taskId: task.id,
      robotId: r.id,
      campus: r.campus,
      level: task.level,
      detail: `#${r.id + 1} 完成 ${task.pointName} · ${task.kindLabel}（等待 ${(task.waitS ?? 0).toFixed(0)} s）`,
    });

    // LIFO 恢复被抢的任务
    const frame = r.suspended.pop();
    if (frame) {
      this.metrics.resumed++;
      this.log.push({
        atS: endS,
        kind: 'resume',
        taskId: frame.task.id,
        robotId: r.id,
        campus: r.campus,
        detail: `#${r.id + 1} 恢复被挂起的 ${frame.task.pointName}（从当前节点重新寻路）`,
      });
      this.beginTravel(r, frame.task, endS, 'resume');
      if (this.params.heapAssign) this.assignQueued(r.campus);
      return;
    }

    // 手里没有下一个任务 → 自动沿最短路返回自己的出发点，停稳后重新占槽
    this.beginReturn(r, endS);
    if (this.params.heapAssign) this.assignQueued(r.campus);
  }

  /** 完成处置后发起回场：复用 leg* 与 travel* 字段，地图按 leg.path+progress 取位 */
  private beginReturn(r: RobotState, atS: number): void {
    if (r.node === r.depotNode) {
      r.status = 'idle';
      r.returnedAtS = atS;
      return;
    }
    const info = this.travelInfo(r.campus, r.node, r.depotNode);
    if (!Number.isFinite(info.s)) {
      // 回不去（理论上不会发生：出发点必然可达）——原地待命兜底，不丢犬
      r.status = 'idle';
      return;
    }
    r.status = 'returning';
    r.returnedAtS = null;
    r.travelStartS = atS;
    r.travelDurS = info.s;
    r.arriveAtS = atS + info.s;
    r.travelM += info.m;
    r.legFrom = info.from;
    r.legTo = r.depotNode;
    r.legPath = info.path;
    r.legLenM = info.m;
    r.legNodes = info.nodes;
    r.legCum = info.cum;
    this.log.push({
      atS,
      kind: 'return',
      robotId: r.id,
      campus: r.campus,
      detail: `#${r.id + 1} 无后续任务，返回出发点（${r.depotId}，${info.m.toFixed(0)} m / ${info.s.toFixed(0)} s）`,
    });
  }

  private generate(fromS: number, dt: number): void {
    const hours = dt / 3600;
    const atS = fromS + dt;
    for (const pt of this.points) {
      const rate = classRate(pt.classId) * this.params.rateScale;
      if (rate <= 0) continue;
      if (this.rand() >= rate * hours) continue;
      this.metrics.drawn++;

      const tpl = sampleTemplate(pt.classId, this.rand(), this.params.emergencyScale);
      this.createTask(pt, tpl, atS, 'gen');
    }
  }

  /**
   * 触发到期的重复上报。
   * 建模依据：同一处故障不会只报一次——多路传感器、不同巡查路过的犬都会再报一遍。
   * 复报进入 createTask 后必然命中「同点 + 同类型 + 同窗口」的去重键，
   * 于是只在原任务上累加 dupCount，不产生新任务。
   */
  private flushDupReports(nowS: number): void {
    if (this.dupQueue.length === 0) return;
    const due = this.dupQueue.filter((d) => d.atS <= nowS);
    if (due.length === 0) return;
    this.dupQueue = this.dupQueue.filter((d) => d.atS > nowS);
    for (const d of due) {
      const pt = this.pointIndex.get(d.pointId);
      if (!pt) continue;
      this.metrics.drawn++;
      this.createTask(pt, { kind: d.kind, label: d.label, level: d.level }, nowS, 'gen');
    }
  }

  private createTask(
    pt: PatrolSelectablePoint,
    tpl: { kind: string; label: string; level: number },
    atS: number,
    origin: 'gen' | 'inject',
  ): OpsTask {
    const key = this.dedup.keyOf(pt.id, tpl.kind, atS);
    const hit = this.dedup.hit(key);
    if (hit) {
      const exist = this.tasks.get(hit.taskId);
      if (exist && exist.state !== 'done') {
        exist.dupCount++;
        this.metrics.deduped++;
        this.log.push({
          atS,
          kind: 'dedup',
          taskId: exist.id,
          campus: pt.campus,
          level: exist.level,
          detail: `去重命中：${pt.name} · ${tpl.label} 已在队列（累计 ×${exist.dupCount + 1}）`,
        });
        return exist;
      }
    }

    const level = Math.max(0, Math.min(MAX_LEVEL, tpl.level));
    const meta = levelMeta(level);
    const seq = ++this.taskSeq;
    const task: OpsTask = {
      id: `T${String(seq).padStart(4, '0')}`,
      seq,
      pointId: pt.id,
      pointName: pt.name,
      campus: pt.campus,
      classId: pt.classId,
      classLabel: pt.classLabel,
      node: pt.graphNode,
      kind: tpl.kind,
      kindLabel: tpl.label,
      level,
      releaseS: atS,
      deadlineS: atS + meta.slaS,
      serviceS: this.serviceS,
      preemptible: true,
      emergency: level === 0,
      dupCount: 0,
      agedCount: 0,
      state: 'queued',
      robotId: null,
      assignedRobotId: null,
      startS: null,
      finishS: null,
      waitS: null,
    };
    this.tasks.set(task.id, task);
    this.lastByPoint.set(pt.id, task);
    this.dedup.remember(key, task.id, atS);
    // 排 1~2 条重复上报（30~180 s 后到），让去重机制在演示里真的会响
    if (this.params.dupChance > 0 && origin === 'gen' && this.rand() < this.params.dupChance) {
      const extra = this.rand() < 0.3 ? 2 : 1;
      for (let i = 0; i < extra; i++) {
        this.dupQueue.push({
          atS: atS + 30 + this.rand() * 150,
          pointId: pt.id,
          kind: task.kind,
          label: task.kindLabel,
          level: task.level,
        });
      }
    }
    if (origin === 'gen') this.metrics.generated++;
    this.metrics.byCampus[task.campus]++;
    this.metrics.byLevel[level]++;
    this.log.push({
      atS,
      kind: origin === 'inject' ? 'inject' : 'gen',
      taskId: task.id,
      campus: task.campus,
      level,
      detail:
        origin === 'inject'
          ? `手动注入 ${pt.name} · ${tpl.label}（L${level}）`
          : `生成 ${CAMPUS_ZH[task.campus]} ${pt.name} · ${tpl.label}（L${level}，${meta.label}）`,
    });

    if (task.emergency) {
      const ok = this.preemptDispatch(task, atS);
      if (!ok) this.enqueue(task, atS);
    } else {
      this.enqueue(task, atS);
    }
    return task;
  }

  private enqueue(task: OpsTask, atS: number): void {
    task.state = 'queued';
    if (this.params.heapAssign) {
      this.queue.push(task);
      this.assignQueued(task.campus);
    } else {
      this.assignWaitingTask(task);
      this.queue.push(task);
    }
    this.log.push({
      atS,
      kind: 'enqueue',
      taskId: task.id,
      campus: task.campus,
      level: task.level,
      robotId: task.assignedRobotId ?? undefined,
      detail: `${task.id} 入 L${task.level} 队列 → #${(task.assignedRobotId ?? 0) + 1}（当前积压 ${this.queue.size}）`,
    });
  }

  /** 当前任务、挂起与已分配等待量共同构成本校区负载，平移到最闲的一台犬 */
  private assignWaitingTask(task: OpsTask): void {
    if (this.params.subareaAssign) {
      const owner = this.subAreaOwner[task.campus].get(task.pointId);
      if (owner !== undefined && this.robots.some((r) => r.id === owner && r.campus === task.campus)) {
        task.assignedRobotId = owner;
        return;
      }
      // 该校区无犬 / 查不到归属：回退旧负载均衡逻辑（无犬时置 null）
    }
    const dogs = this.robots.filter((r) => r.campus === task.campus);
    if (dogs.length === 0) {
      task.assignedRobotId = null;
      return;
    }
    const queued = this.queue.toArray();
    const ranked = dogs.map((r) => {
      const waiting = queued.filter((t) => t.assignedRobotId === r.id).length;
      const load = (r.task ? 1 : 0) + r.suspended.length + waiting;
      return { id: r.id, waiting, load };
    });
    ranked.sort((a, b) => a.load - b.load || a.waiting - b.waiting || a.id - b.id);
    task.assignedRobotId = ranked[0].id;
  }

  /** 犬到目标节点的当前距离（米）：行驶/回场中从当前位置接续，否则从所在/任务节点算起；不修改状态 */
  private dogTaskDistanceM(r: RobotState, toNode: string): number {
    if (r.status === 'travel' || r.status === 'returning') {
      const origin = this.captureOrigin(r, this.tS);
      if (origin) return this.travelFrom(r.campus, origin, toNode).m;
    }
    const fromNode = r.status === 'service' && r.task ? r.task.node : r.node;
    return this.travelInfo(r.campus, fromNode, toNode).m;
  }

  /** 按堆评分重算某校区全部等待任务的归属（仅 heapAssign=true 生效） */
  private assignQueued(campus: CampusKey): void {
    if (!this.params.heapAssign) return;
    const allQueued = this.queue.toArray();
    const queued = allQueued.filter((t) => t.campus === campus);
    const queuedIds = new Set<string>();
    for (const t of allQueued) queuedIds.add(t.id);
    for (const id of this.lastDecisions.keys()) {
      if (!queuedIds.has(id)) this.lastDecisions.delete(id);
    }
    if (queued.length === 0) return;
    const dogs = this.robots.filter((r) => r.campus === campus);
    if (dogs.length === 0) {
      for (const t of queued) {
        t.assignedRobotId = null;
        this.lastDecisions.delete(t.id);
      }
      return;
    }
    const dogById = new Map<number, RobotState>();
    for (const r of dogs) dogById.set(r.id, r);
    const taskById = new Map<string, OpsTask>();
    for (const t of queued) taskById.set(t.id, t);
    const decisions = assignByHeap(
      queued.map((t) => ({
        id: t.id,
        level: t.level,
        deadlineS: t.deadlineS,
        seq: t.seq,
        pointId: t.pointId,
        node: t.node,
      })),
      dogs.map((r) => ({ robotId: r.id, baseLoad: (r.task ? 1 : 0) + r.suspended.length })),
      {
        distanceM: (robotId, task) => {
          const dog = dogById.get(robotId);
          return dog ? this.dogTaskDistanceM(dog, task.node) : Number.POSITIVE_INFINITY;
        },
        ownerOf: (pointId) => this.subAreaOwner[campus].get(pointId),
      },
    );
    for (const decision of decisions) {
      const t = taskById.get(decision.taskId);
      if (t) t.assignedRobotId = decision.robotId;
      this.lastDecisions.set(decision.taskId, decision);
    }
  }

  private assignAllQueued(): void {
    for (const campus of CAMPUS_ORDER) this.assignQueued(campus);
  }

  private resetLegacyAssignments(): void {
    this.lastDecisions.clear();
    const queued = this.queue.toArray();
    for (const t of queued) t.assignedRobotId = null;
    for (const t of queued) this.assignWaitingTask(t);
  }

  /** 编成变化（回收/故障/投放之外的移除）后按当前策略重挂等待任务 */
  private reassignAfterRosterChange(campus: CampusKey, removedId: number): void {
    if (this.params.subareaAssign) this.recomputeSubAreas(campus);
    if (this.params.heapAssign) {
      this.assignQueued(campus);
      return;
    }
    if (this.params.subareaAssign) return;
    for (const t of this.queue.toArray()) {
      // 名下等待任务 + 回公共池的无主任务都要重新找归属，否则无犬校区投新狗也领不到单
      if (t.assignedRobotId !== removedId && t.assignedRobotId !== null) continue;
      const others = this.robots.filter((o) => o.campus === t.campus);
      if (others.length === 0) {
        t.assignedRobotId = null;
      } else {
        const queued = this.queue.toArray();
        const ranked = others
          .map((o) => {
            const waiting = queued.filter((x) => x.assignedRobotId === o.id).length;
            return { id: o.id, load: (o.task ? 1 : 0) + o.suspended.length + waiting };
          })
          .sort((a, b) => a.load - b.load || a.id - b.id);
        t.assignedRobotId = ranked[0].id;
      }
    }
  }

  /**
   * 应急抢占：
   *   1. 有本校区空闲犬 → 直接接；
   *   2. 否则抢「行驶中、当前任务级别最低」的犬（服务中是临界区，不抢）；
   *   3. 全在服务 / 挂起栈满 → 降级为排队并记 violation。
   */
  private preemptDispatch(task: OpsTask, atS: number): boolean {
    let dogs = this.robots.filter((r) => r.campus === task.campus);
    if (dogs.length === 0) return false;
    if (this.params.subareaAssign) {
      const owner = this.subAreaOwner[task.campus].get(task.pointId);
      if (owner !== undefined) {
        // 应急也守片区：只保留该点位所在片区的唯一归属犬，绝不叫邻区空闲犬跨区支援
        dogs = dogs.filter((r) => r.id === owner);
        if (dogs.length === 0) return false;
      }
    }

    const idle = dogs.find((r) => r.status === 'idle' || r.status === 'returning');
    if (idle) {
      // 回场途中的应急接单也从当前位置接续，不先退回出发点
      const origin = idle.status === 'returning' ? this.captureOrigin(idle, atS) : null;
      this.metrics.preempted++;
      this.log.push({
        atS,
        kind: 'preempt',
        taskId: task.id,
        robotId: idle.id,
        campus: task.campus,
        detail: `应急 ${task.pointName} → #${idle.id + 1}（${idle.status === 'returning' ? '回场犬从当前位置接单' : '空闲犬直接接单'}）`,
      });
      this.beginTravel(idle, task, atS, 'preempt', origin);
      if (this.params.heapAssign) this.assignQueued(task.campus);
      this.replan(task.campus, atS);
      return true;
    }

    const traveling = dogs.filter((r) => r.status === 'travel' && r.task && r.task.preemptible && !r.task.emergency);
    if (traveling.length === 0) {
      this.metrics.violations++;
      this.log.push({
        atS,
        kind: 'violate',
        taskId: task.id,
        campus: task.campus,
        detail: `该校区犬均在处置临界区，应急 ${task.pointName} 只能排队等待`,
      });
      return false;
    }

    traveling.sort(
      (a, b) => (b.task!.level - a.task!.level) || (a.arriveAtS - atS) - (b.arriveAtS - atS),
    );
    const victim = traveling[0];
    if (victim.suspended.length >= this.params.maxSuspend) {
      this.metrics.violations++;
      this.log.push({
        atS,
        kind: 'violate',
        taskId: task.id,
        robotId: victim.id,
        campus: task.campus,
        detail: `#${victim.id + 1} 挂起栈已满（${this.params.maxSuspend} 层），应急降级为插队排队`,
      });
      return false;
    }

    const dropped = victim.task!;
    // 抢占前先把「此刻在路上哪一段」记下来：新任务从当前位置接上，而不是退回出发点重算
    const origin = this.captureOrigin(victim, atS);
    dropped.state = 'suspended';
    victim.suspended.push({ task: dropped, node: victim.node });
    this.metrics.suspended++;
    this.log.push({
      atS,
      kind: 'suspend',
      taskId: dropped.id,
      robotId: victim.id,
      campus: task.campus,
      level: dropped.level,
      detail: `#${victim.id + 1} 挂起 ${dropped.pointName}（L${dropped.level}），让位应急`,
    });

    victim.task = null;
    victim.status = 'idle';
    this.metrics.preempted++;
    this.log.push({
      atS,
      kind: 'preempt',
      taskId: task.id,
      robotId: victim.id,
      campus: task.campus,
      detail: `应急 ${task.pointName} → #${victim.id + 1}（抢占行驶段）`,
    });
    this.beginTravel(victim, task, atS, 'preempt', origin);
    if (this.params.heapAssign) this.assignQueued(task.campus);
    this.replan(task.campus, atS);
    return true;
  }

  /** 应急后该校区重新分派：空闲犬按「级别 → 最晚开始 → 最近」重新领单 */
  private replan(campus: CampusKey, atS: number): void {
    let count = 0;
    for (const r of this.robots) {
      if (r.campus !== campus || r.status !== 'idle') continue;
      const next = this.queue.popBest(campus, r.id);
      if (!next) break;
      this.beginTravel(r, next, atS, 'replan');
      count++;
    }
    this.log.push({
      atS,
      kind: 'replan',
      campus,
      detail: `${CAMPUS_ZH[campus]} 重新分配路径：${count} 台犬换任务，队列剩余 ${this.queue.size}`,
    });
  }

  private dispatchIdle(atS: number): void {
    for (const r of this.robots) {
      if (r.status !== 'idle' && r.status !== 'returning') continue;
      const task = this.queue.popBest(r.campus, r.id);
      if (!task) continue;
      // 回场途中被派单：直接从当前位置接新任务（沿用抢占的 origin 接续），不先退回口
      const origin = r.status === 'returning' ? this.captureOrigin(r, atS) : null;
      this.beginTravel(r, task, atS, 'dispatch', origin);
    }
  }

  /**
   * 开始一段行驶。
   *
   * origin 只在「行驶中被抢占」时传入：此时犬不在任何节点上，新的这一段要
   * 从当前画面位置接上（prepend），否则它会先退回原出发点再出发——地图上看就是倒退。
   * 时间同样按「到下一个节点的剩余距离 + 下一个节点到目标的最短路」算，不留偏差。
   */
  private beginTravel(
    r: RobotState,
    task: OpsTask,
    atS: number,
    why: 'dispatch' | 'preempt' | 'resume' | 'replan',
    origin?: TravelOrigin | null,
  ): void {
    const info = origin
      ? this.travelFrom(r.campus, origin, task.node)
      : this.travelInfo(r.campus, r.node, task.node);
    task.state = 'running';
    task.robotId = r.id;
    task.assignedRobotId = r.id;
    if (task.startS === null) task.startS = atS;
    task.waitS = atS - task.releaseS;
    if (atS > task.deadlineS) {
      this.metrics.slaMiss++;
      this.log.push({
        atS,
        kind: 'violate',
        taskId: task.id,
        robotId: r.id,
        campus: r.campus,
        level: task.level,
        detail: `${task.id} 超过最晚开始 ${(atS - task.deadlineS).toFixed(0)} s 才派工（L${task.level} SLA ${(task.deadlineS - task.releaseS).toFixed(0)} s）`,
      });
    }
    if (task.waitS >= 0) {
      this.waitSumS += task.waitS;
      this.waitCount++;
      this.metrics.maxWaitS = Math.max(this.metrics.maxWaitS, task.waitS);
    }

    r.task = task;
    r.status = 'travel';
    r.returnedAtS = null;
    r.travelStartS = atS;
    r.travelDurS = Number.isFinite(info.s) ? info.s : 0;
    r.arriveAtS = atS + r.travelDurS;
    r.travelM += Number.isFinite(info.m) ? info.m : 0;
    // 记录本段几何：地图页靠它把「从哪个节点到哪个节点」画出来并按进度取位。
    r.legFrom = info.from;
    r.legTo = task.node;
    r.legPath = info.path;
    r.legLenM = Number.isFinite(info.m) ? info.m : 0;
    r.legNodes = info.nodes;
    r.legCum = info.cum;

    if (why !== 'resume') this.metrics.dispatched++;
    if (why !== 'dispatch') return;
    this.log.push({
      atS,
      kind: 'dispatch',
      taskId: task.id,
      robotId: r.id,
      campus: r.campus,
      level: task.level,
      detail: `#${r.id + 1} 领单 ${task.pointName}（L${task.level}，行驶 ${r.travelDurS.toFixed(0)} s）`,
    });
  }

  /* ─────────────── 动态障碍（运行时临时封边覆盖层） ─────────────── */

  /**
   * 路由图视图：该校区无动态封边时直接返回原图（零拷贝）；
   * 否则返回缓存的浅拷贝，只把动态封边集合里的非永久封路边复制一份标 blocked: true。
   * 绝不修改 this.graphs 里的原始 edge 对象，也不改 router.ts。
   */
  private routingGraph(campus: CampusKey): CampusGraph {
    const base = this.graphs[campus];
    const blocked = this.dynamicBlocked[campus];
    if (blocked.size === 0) return base;
    const cached = this.routingCache.get(campus);
    if (cached) return cached;
    const view: CampusGraph = {
      ...base,
      edges: base.edges.map((e) =>
        !e.blocked && blocked.has(edgeKey(e.from, e.to)) ? { ...e, blocked: true } : e,
      ),
    };
    this.routingCache.set(campus, view);
    return view;
  }

  /** 临时封边变化后统一失效路由图缓存与路段缓存（travelCache 的键不含封边状态） */
  private invalidateRoutingCache(): void {
    this.routingCache.clear();
    this.travelCache.clear();
  }

  /** 按当前活跃障碍重算某校区 dynamicBlocked；集合有变化时清缓存并返回 true */
  private recomputeDynamicBlocked(campus: CampusKey): boolean {
    const next = new Set<string>();
    for (const o of this.obstacles) {
      if (o.campus !== campus) continue;
      for (const k of o.blockedEdgeKeys) next.add(k);
    }
    const prev = this.dynamicBlocked[campus];
    let changed = prev.size !== next.size;
    if (!changed) {
      for (const k of next) {
        if (!prev.has(k)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return false;
    this.dynamicBlocked[campus] = next;
    this.invalidateRoutingCache();
    return true;
  }

  /** 折线按弧长取中点（自动障碍的圆心；退化折线退回首点） */
  private polylineMidpoint(pts: [number, number][]): [number, number] {
    if (pts.length === 0) return [0, 0];
    if (pts.length === 1) return [pts[0][0], pts[0][1]];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    if (!(total > 1e-9)) return [pts[0][0], pts[0][1]];
    const target = total / 2;
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (seg > 1e-12 && acc + seg >= target) {
        const u = Math.max(0, Math.min(1, (target - acc) / seg));
        return [
          pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u,
          pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u,
        ];
      }
      acc += seg;
    }
    const last = pts[pts.length - 1];
    return [last[0], last[1]];
  }

  /**
   * 自动障碍事件流（独立随机流）。
   * 门控：rateScale ≤ 0 关闭全部自动事件（既有测试约定）；obstacleRatePerHour ≤ 0
   * 单独关闭自动障碍。关闭时直接 return、不消耗 obstacleRand；开启时每个仿真步
   * 固定先抽 1 个随机数 r 再判 r < rate*dt/3600，保证同参数同 seed 的序列确定。
   * 触发顺序：抽校区（有犬校区，north/south/east 顺序）→ 抽边（非 blocked 且 length>0
   * 等概率）→ 抽 kind（construction/crowd 各 0.5）。圆心取边几何中点（折线按弧长）。
   */
  private maybeSpawnObstacle(prev: number, dt: number): void {
    if (this.params.rateScale <= 0 || this.params.obstacleRatePerHour <= 0) return;
    const r = this.obstacleRand();
    const probability = (this.params.obstacleRatePerHour * dt) / 3600;
    if (!(probability > 0) || r >= probability) return;

    const campuses: CampusKey[] = [];
    for (const c of ['north', 'south', 'east'] as CampusKey[]) {
      if (this.robots.some((robot) => robot.campus === c)) campuses.push(c);
    }
    if (campuses.length === 0) return;
    const campus =
      campuses[Math.min(campuses.length - 1, Math.floor(this.obstacleRand() * campuses.length))];

    const graph = this.graphs[campus];
    const pool = graph.edges.filter((e) => !e.blocked && e.length > 1e-9);
    if (pool.length === 0) return;
    const edge = pool[Math.min(pool.length - 1, Math.floor(this.obstacleRand() * pool.length))];
    const kind: ObstacleKind = this.obstacleRand() < 0.5 ? 'construction' : 'crowd';

    let x: number;
    let z: number;
    if (edge.line && edge.line.length >= 2) {
      [x, z] = this.polylineMidpoint(edge.line);
    } else {
      const a = this.nodeIndexes[campus].byId.get(edge.from);
      const b = this.nodeIndexes[campus].byId.get(edge.to);
      if (!a || !b) return;
      x = (a.x + b.x) / 2;
      z = (a.z + b.z) / 2;
    }
    this.addObstacle(prev + dt, {
      campus,
      x,
      z,
      radiusM: this.params.obstacleRadiusM,
      durationS: this.params.obstacleDurationS,
      kind,
    });
  }

  /** 新增一个动态障碍：圈查受影响边 → 更新临时封边/缓存/指标/日志 → 只重排撞上的犬 */
  private addObstacle(atS: number, spec: ObstacleSpec): DynamicObstacle {
    const kind = spec.kind ?? 'construction';
    const radiusM = spec.radiusM ?? this.params.obstacleRadiusM;
    const durationS = spec.durationS ?? this.params.obstacleDurationS;
    const blockedEdgeKeys = affectedEdges(
      this.graphs[spec.campus],
      this.nodeIndexes[spec.campus],
      spec.x,
      spec.z,
      radiusM,
    );
    const seq = ++this.obstacleSeq;
    const id = `OB${String(seq).padStart(2, '0')}`;
    const obstacle: DynamicObstacle = {
      id,
      seq,
      campus: spec.campus,
      kind,
      kindLabel: OBSTACLE_KIND_LABEL[kind],
      x: spec.x,
      z: spec.z,
      radiusM,
      startS: atS,
      endS: atS + durationS,
      blockedEdgeKeys,
      blockedEdges: blockedEdgeKeys.length,
    };
    this.obstacles.push(obstacle);
    this.recomputeDynamicBlocked(spec.campus);
    this.metrics.obstaclesSpawned++;
    this.log.push({
      atS,
      kind: 'obstacle',
      campus: spec.campus,
      detail: `新动态障碍 ${id}（${obstacle.kindLabel}）：圆心 (${fmtCoord(obstacle.x)},${fmtCoord(obstacle.z)}) 半径 ${radiusM} m，预计 ${durationS} s，临时封边 ${obstacle.blockedEdges} 条`,
    });
    this.rerouteAffectedDogs(spec.campus, atS);
    return obstacle;
  }

  /** 到期障碍（endS <= nowS）移出活跃列表，重算受影响校区临时封边；到期不重排任何犬 */
  private expireObstacles(nowS: number): void {
    if (this.obstacles.length === 0) return;
    const active: DynamicObstacle[] = [];
    const expired: DynamicObstacle[] = [];
    for (const o of this.obstacles) {
      if (o.endS <= nowS) expired.push(o);
      else active.push(o);
    }
    if (expired.length === 0) return;
    this.obstacles = active;
    const campuses = new Set<CampusKey>();
    for (const o of expired) campuses.add(o.campus);
    for (const campus of campuses) this.recomputeDynamicBlocked(campus);
    this.metrics.obstaclesExpired += expired.length;
    for (const o of expired) {
      this.log.push({
        atS: nowS,
        kind: 'obstacle-clear',
        campus: o.campus,
        detail: `障碍 ${o.id} 解除（临时封边 ${o.blockedEdges} 条恢复）`,
      });
    }
  }

  /** 从「下一个到达节点」起的剩余边键集合；当前正在走的边不计入 */
  private remainingEdgeKeys(r: RobotState, atS: number): Set<string> {
    const out = new Set<string>();
    if (
      r.legPath.length < 2 ||
      r.legNodes.length !== r.legPath.length ||
      r.legCum.length !== r.legPath.length
    ) {
      return out;
    }
    if (!(r.travelDurS > 1e-9) || !(r.legLenM > 1e-9)) return out;
    const progress = Math.max(0, Math.min(1, (atS - r.travelStartS) / r.travelDurS));
    const arc = progress * r.legLenM;
    const cum = r.legCum;
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] <= arc) i++;
    let nextIdx = -1;
    for (let j = i + 1; j < r.legNodes.length; j++) {
      if (r.legNodes[j] !== null) {
        nextIdx = j;
        break;
      }
    }
    if (nextIdx < 0) return out;
    let prev: string | null = null;
    for (let j = nextIdx; j < r.legNodes.length; j++) {
      const id = r.legNodes[j];
      if (id === null) continue;
      if (prev !== null && prev !== id) out.add(edgeKey(prev, id));
      prev = id;
    }
    return out;
  }

  /**
   * 只重排「撞上」的犬：仅 travel / returning 且剩余边（下一到达节点起算）与
   * 本校区 dynamicBlocked 有交集者才改道，其余犬任何字段都不动。
   * 改道用 travelFrom（内部走 routingGraph 自动避开临时封边），从当前位置接续不瞬移；
   * 不改任务状态/startS/waitS/status/dispatched/travelM。无替代路径则保留原路段并记日志。
   */
  private rerouteAffectedDogs(campus: CampusKey, atS: number): void {
    const blocked = this.dynamicBlocked[campus];
    if (blocked.size === 0) return;
    for (const r of this.robots) {
      if (r.campus !== campus) continue;
      if (r.status !== 'travel' && r.status !== 'returning') continue;
      const remaining = this.remainingEdgeKeys(r, atS);
      let hit = false;
      for (const k of remaining) {
        if (blocked.has(k)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
      const to = r.status === 'travel' ? r.task?.node : r.depotNode;
      if (!to) continue;
      const origin = this.captureOrigin(r, atS);
      if (!origin) continue;
      const info = this.travelFrom(r.campus, origin, to);
      if (Number.isFinite(info.s)) {
        r.travelStartS = atS;
        r.travelDurS = info.s;
        r.arriveAtS = atS + info.s;
        r.legFrom = info.from;
        r.legTo = to;
        r.legPath = info.path;
        r.legLenM = info.m;
        r.legNodes = info.nodes;
        r.legCum = info.cum;
        this.metrics.obstacleReroutes++;
        this.log.push({
          atS,
          kind: 'obstacle-reroute',
          robotId: r.id,
          taskId: r.task?.id,
          campus,
          level: r.task?.level,
          detail: `#${r.id + 1} 前方路线被动态障碍阻断，从当前点改道前往（剩余 ${info.m.toFixed(0)} m / ${info.s.toFixed(0)} s）`,
        });
      } else {
        this.log.push({
          atS,
          kind: 'obstacle',
          campus,
          robotId: r.id,
          detail: `#${r.id + 1} 前方被障碍阻断且无替代路径，保持原路段（记录遗留）`,
        });
      }
    }
  }

  /** 一段路的完整描述：几何（折线 + 逐点累积弧长）与耗时，供快照与抢占重算共用 */
  private travelInfo(campus: CampusKey, from: string, to: string): LegInfo {
    if (from === to) {
      const p = this.coordOf(campus, from);
      return { s: 0, m: 0, from, path: [p], nodes: [from], cum: [0] };
    }
    const key = `${campus}|${from}|${to}`;
    const hit = this.travelCache.get(key);
    if (hit) return hit;
    const graph = this.routingGraph(campus);
    const sp = shortestPath(graph, from, to);
    let info: LegInfo;
    if (!sp) {
      info = { s: Number.POSITIVE_INFINITY, m: Number.POSITIVE_INFINITY, from, path: [], nodes: [], cum: [] };
    } else {
      // 弯折边沿真实道路折线走（边上 line），内部插值点标 null；
      // 计时/里程仍以边权总长为准，累积弧长按比例缩放保证进度与时间一致。
      const { path, nodes } = nodesToAnnotatedLine(graph, sp.nodes);
      const cum = cumulative(path);
      const total = cum[cum.length - 1];
      const scale = total > 1e-6 ? sp.length / total : 1;
      const scaled = cum.map((v) => v * scale);
      info = {
        s: sp.length / this.speedMps,
        m: sp.length,
        from,
        path,
        nodes,
        cum: scaled,
      };
    }
    this.travelCache.set(key, info);
    return info;
  }

  /**
   * 从「路上某一点」接一段新路：先开到前方最近节点，再走最短路到目标。
   * 时间与里程都按这个口径算，不重复计算已经开过的距离。
   */
  private travelFrom(campus: CampusKey, origin: TravelOrigin, to: string): LegInfo {
    const rest = this.travelInfo(campus, origin.nextNode, to);
    const remainS = origin.toNextM / this.speedMps;
    const path: [number, number][] = [origin.pos, ...rest.path];
    const nodes: Array<string | null> = [null, ...rest.nodes];
    const cum = cumulative(path);
    const total = cum[cum.length - 1];
    const scale = total > 1e-6 && Number.isFinite(rest.m + origin.toNextM) ? (rest.m + origin.toNextM) / total : 1;
    return {
      s: remainS + rest.s,
      m: origin.toNextM + rest.m,
      from: origin.nextNode,
      path,
      nodes,
      cum: cum.map((v) => v * scale),
    };
  }

  /** 行驶/回场中的犬此刻在路上哪个点、前方最近节点是谁、过去还要多少米 */
  private captureOrigin(r: RobotState, atS: number): TravelOrigin | null {
    if ((r.status !== 'travel' && r.status !== 'returning') || r.legPath.length < 2 || !(r.travelDurS > 1e-9)) return null;
    const p = Math.max(0, Math.min(1, (atS - r.travelStartS) / r.travelDurS));
    const arc = p * r.legLenM;
    const cum = r.legCum;
    if (cum.length !== r.legPath.length) return null;
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] <= arc) i++;
    const segLen = cum[i + 1] - cum[i];
    const u = segLen > 1e-9 ? Math.max(0, Math.min(1, (arc - cum[i]) / segLen)) : 0;
    const a = r.legPath[i];
    const b = r.legPath[i + 1];
    const pos: [number, number] = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
    let nextIdx = -1;
    for (let j = i + 1; j < r.legNodes.length; j++) {
      if (r.legNodes[j]) {
        nextIdx = j;
        break;
      }
    }
    if (nextIdx < 0) return null;
    return {
      pos,
      nextNode: r.legNodes[nextIdx] as string,
      toNextM: Math.max(0, cum[nextIdx] - arc),
    };
  }

  private coordOf(campus: CampusKey, node: string): [number, number] {
    const c = nodeCoords(this.graphs[campus]).get(node);
    return c ? [c[0], c[1]] : [0, 0];
  }

  /** 片区快照视图：campus 固定 north→south→east，同校区 robotId 升序；深拷贝数组防外部改写 */
  private subareaViews(): SubAreaView[] {
    if (!this.params.subareaAssign) return [];
    const out: SubAreaView[] = [];
    for (const campus of CAMPUS_ORDER) {
      const list = this.subareas[campus] ?? [];
      const sorted = list.slice().sort((a, b) => a.robotId - b.robotId);
      for (const a of sorted) {
        out.push({
          campus: a.campus,
          robotId: a.robotId,
          fromRank: a.fromRank,
          toRank: a.toRank,
          pointCount: a.pointCount,
          pointIds: a.pointIds.slice(),
          pointNames: a.pointNames.slice(),
        });
      }
    }
    return out;
  }

  private taskView(t: OpsTask, nowS: number): QueueTaskView {
    const meta = levelMeta(t.level);
    return {
      id: t.id,
      pointName: t.pointName,
      campus: t.campus,
      campusName: CAMPUS_ZH[t.campus],
      classLabel: t.classLabel,
      kindLabel: t.kindLabel,
      level: t.level,
      levelLabel: meta.label,
      levelColor: meta.color,
      waitS: Math.max(0, nowS - t.releaseS),
      remainS: t.deadlineS - nowS,
      dupCount: t.dupCount,
      agedCount: t.agedCount,
      assignedRobotId: t.assignedRobotId,
    };
  }

  private robotView(r: RobotState, nowS: number, queued: OpsTask[]): RobotView {
    const dur = r.travelDurS > 0 ? r.travelDurS : 0;
    const traveling = r.status === 'travel' || r.status === 'returning';
    const progress =
      traveling && dur > 0 ? Math.max(0, Math.min(1, (nowS - r.travelStartS) / dur)) : r.status === 'idle' ? 0 : 1;
    const meta = r.task ? levelMeta(r.task.level) : null;
    const here = pointAtRatio(r.legPath, r.legCum, progress);
    // 处置中犬已经站在任务点位上（r.node 要到 finish 才更新），位置取任务节点
    const anchorNode = r.status === 'service' && r.task ? r.task.node : r.node;
    const pos: [number, number] = traveling && here ? here : this.coordOf(r.campus, anchorNode);
    return {
      id: r.id,
      campus: r.campus,
      campusName: CAMPUS_ZH[r.campus],
      status: r.status,
      statusLabel: STATUS_ZH[r.status],
      taskLabel: r.task ? `${r.task.pointName} · ${r.task.kindLabel}` : null,
      taskLevel: r.task ? r.task.level : null,
      taskLevelLabel: meta ? meta.label : null,
      progress,
      remainS: traveling ? Math.max(0, r.arriveAtS - nowS) : r.status === 'service' ? Math.max(0, r.serviceEndS - nowS) : 0,
      suspendedCount: r.suspended.length,
      suspendedLabels: r.suspended.map((f) => `${f.task.pointName}（L${f.task.level}）`),
      doneCount: r.doneCount,
      travelM: r.travelM,
      // 折线按快照拷贝：既保证可 JSON 序列化，也不会让订阅方改到内核缓存
      leg:
        traveling && r.legPath.length > 0
          ? {
              from: r.legFrom,
              to: r.legTo,
              path: r.legPath.map((p) => [p[0], p[1]] as [number, number]),
              lengthM: r.legLenM,
              progress,
            }
          : null,
      node: anchorNode,
      pos: [pos[0], pos[1]],
      depotId: r.depotId,
      atDepot: this.isParked(r),
      returnedAtS: r.returnedAtS,
      taskId: r.task ? r.task.id : null,
      taskKind: r.task ? r.task.kindLabel : null,
      taskPointId: r.task ? r.task.pointId : null,
      taskPointNode: r.task ? r.task.node : null,
      taskReleaseS: r.task ? r.task.releaseS : null,
      taskStartS: r.task ? r.task.startS : null,
      currentTask: r.task ? this.taskView(r.task, nowS) : null,
      suspendedTasks: r.suspended.map((frame) => this.taskView(frame.task, nowS)),
      waitingTasks: queued.filter((task) => task.assignedRobotId === r.id).map((task) => this.taskView(task, nowS)),
    };
  }

  private makeRobot(a: PatrolAgent): RobotState {
    return {
      id: a.robotId,
      campus: a.campus,
      depotNode: a.depotNode,
      depotId: a.depotId ?? `${a.campus}:${a.depotNode}`,
      node: a.depotNode,
      status: 'idle',
      returnedAtS: 0,
      task: null,
      travelStartS: 0,
      travelDurS: 0,
      arriveAtS: 0,
      serviceEndS: 0,
      suspended: [],
      doneCount: 0,
      travelM: 0,
      busyS: 0,
      legFrom: a.depotNode,
      legTo: a.depotNode,
      legPath: [],
      legLenM: 0,
      legNodes: [a.depotNode],
      legCum: [0],
    };
  }

  /* ─────────────── 出发点槽位（投放/回收） ─────────────── */

  /** 占槽判定：狗的身体停在该出发点（idle 且 node==depotNode） */
  private isParked(r: RobotState): boolean {
    return r.status === 'idle' && r.node === r.depotNode;
  }

  /** 该口停着的狗，按 returnedAtS 升序（最早的在前；手动回收取最后一只） */
  private parkedAt(depotId: string): RobotState[] {
    return this.robots
      .filter((r) => r.depotId === depotId && this.isParked(r))
      .sort((a, b) => (a.returnedAtS ?? 0) - (b.returnedAtS ?? 0) || a.id - b.id);
  }

  /** 全部出发点配置：优先用构造传入的 depots，否则按 robots 的 depotId 聚合兜底 */
  private depotList(): Array<{ depotId: string; campus: CampusKey; node: string; label: string }> {
    if (this.depotConfigs) {
      const out: Array<{ depotId: string; campus: CampusKey; node: string; label: string }> = [];
      for (const campus of ['north', 'south', 'east'] as CampusKey[]) {
        for (const d of this.depotConfigs[campus] ?? []) {
          out.push({ depotId: `${campus}:${d.id}`, campus, node: d.node, label: d.label });
        }
      }
      if (out.length > 0) return out;
    }
    const seen = new Map<string, { depotId: string; campus: CampusKey; node: string; label: string }>();
    for (const r of this.robots) {
      if (!seen.has(r.depotId)) {
        seen.set(r.depotId, { depotId: r.depotId, campus: r.campus, node: r.depotNode, label: `${CAMPUS_ZH[r.campus]}出发点` });
      }
    }
    return [...seen.values()];
  }

  private findDepot(depotId: string): { depotId: string; campus: CampusKey; node: string; label: string } | null {
    return this.depotList().find((d) => d.depotId === depotId) ?? null;
  }

  private depotViews(): DepotSlotView[] {
    return this.depotList().map((d) => {
      const parked = this.parkedAt(d.depotId).map((r) => r.id);
      const away = this.robots.filter((r) => r.depotId === d.depotId && !this.isParked(r)).map((r) => r.id);
      return {
        depotId: d.depotId,
        campus: d.campus,
        label: d.label,
        node: d.node,
        parked,
        away,
        canDeploy: parked.length === 0,
      };
    });
  }

  /**
   * 移除一只停驻犬（手动回收 / 溢出自动回收共用）。
   * 它必然 idle 无任务；名下若有已分配的等待任务，改派给同校区其他狗，无狗则回公共池。
   */
  private removeRobot(r: RobotState, reason: string): void {
    const idx = this.robots.indexOf(r);
    if (idx < 0) return;
    this.robots.splice(idx, 1);
    this.reassignAfterRosterChange(r.campus, r.id);
    this.log.push({
      atS: this.tS,
      kind: 'recall',
      robotId: r.id,
      campus: r.campus,
      detail: `#${r.id + 1} 回收（${reason}）`,
    });
  }

  private emptyMetrics(): OpsMetrics {
    return {
      drawn: 0,
      generated: 0,
      deduped: 0,
      dispatched: 0,
      done: 0,
      preempted: 0,
      suspended: 0,
      resumed: 0,
      aged: 0,
      slaMiss: 0,
      violations: 0,
      obstaclesSpawned: 0,
      obstaclesExpired: 0,
      obstacleReroutes: 0,
      faults: 0,
      byCampus: { north: 0, south: 0, east: 0 },
      byLevel: [0, 0, 0, 0],
      queueDepth: 0,
      levelSizes: [0, 0, 0, 0],
      avgWaitS: 0,
      maxWaitS: 0,
      busyS: 0,
    };
  }
}
