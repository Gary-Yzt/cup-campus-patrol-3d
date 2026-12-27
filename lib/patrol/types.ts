/**
 * 多四足机器人校园巡检 —— 公共类型
 *
 * 坐标约定（与数据管线一致）：
 *   数据 [x, z]：x 向东为正，z 向南为正（北 = -Z），单位米；
 *   Three.js：(x, 0, z)，Y 轴向上。北校园因此落在场景 -Z 一侧。
 */

export type CampusKey = 'north' | 'south' | 'east';

export interface CampusMeta {
  key: CampusKey;
  name: string;
  center: [number, number];
  /** 米制外包盒 [minX, minZ, maxX, maxZ] */
  extent: [number, number, number, number];
}

export interface Building3d {
  id: string;
  name: string;
  campus: CampusKey;
  category: string;
  /** 更细的 OSM 类型（如 experiment_building / teaching），用于材质语义 */
  building_type?: string;
  height: number;
  levels: number | null;
  footprint: [number, number][];
  /** 内院/天井内环（洞），坐标同 footprint；回字形楼用，缺省表示实心 */
  holes?: [number, number][][];
  centroid: [number, number];
  /** 净占地面积（m²，外环减全部内环）；0 表示线/点要素（如球场边线），无体积 */
  area_m2: number;
  source: 'geojson' | 'layout-fallback';
}

export interface Venue3d {
  id: string;
  name: string;
  campus: CampusKey;
  type: 'sport' | 'water' | 'wood' | 'parking';
  sport: string | null;
  footprint: [number, number][];
  centroid: [number, number];
  /** footprint 面积（m²） */
  area_m2: number;
}

export interface TreePoint {
  x: number;
  z: number;
  campus: CampusKey;
}

export interface RoadSeg {
  id: string;
  name: string;
  campus: CampusKey;
  /** 官方数据的道路等级：service / pedestrian / path / footway … */
  class: string;
  /** 路面宽度（米）；缺省时按等级兜底 */
  width?: number;
  arterial: boolean;
  /** 仅补视觉路面，不进入巡检图（如北/南校区之间的中石路及短接头） */
  visualOnly?: boolean;
  /** geojson 原始等级；视觉中石路的 class 为 service、sourceClass 为 secondary */
  sourceClass?: string;
  line: [number, number][];
  length: number;
}

/** 面状铺装（geojson 里 highway=Polygon 的广场/路口面） */
export interface PavedArea {
  id: string;
  campus: CampusKey;
  class: string;
  name: string;
  area_m2: number;
  ring: [number, number][];
}

export interface GraphNode {
  id: string;
  name: string;
  type: string;
  x: number;
  z: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  length: number;
  /**
   * 建图时从源道路带过来的等级（graph.json 已有，如 service / pedestrian / path）。
   * 只作视觉铺设的宽度/高度兜底；可通行性仍只看 blocked。
   */
  road?: string;
  /** 建图时从源道路带过来的名称（如 人行虚线 / 接驳）。 */
  name?: string;
  /**
   * 沿真实道路的折线（米制 [x,z]，含两端点，方向 from→to）。
   * 只有弯折边（记录弧长明显大于两端直线距离）才有；缺省时运行时回退两端直线。
   * 阶段五 step2 起 length ≡ line 真实弧长（保留 1 位小数）：计时里程与几何弧长
   * 同口径，scene/team/kernel 用 length 切几何 arc 时不再瞬移，求解计时/里程仍一律
   * 以 length 为准，line 只决定几何走法。
   */
  line?: [number, number][];
  /**
   * 封路清单 v2（blocked_routes.json）标记的机器狗不可通行边。
   * data.ts 原样透传 graph.edges，router.ts 建邻接表时排除；运行时可读、可配置，
   * 代码里没有任何边 id 硬编码。调度台与控制台共用同一份标记。
   */
  blocked?: boolean;
}

export interface CampusGraph {
  depot: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  poiNodes: Record<string, [string, number]>;
}

export interface PatrolPointCfg {
  id: string;
  campus: CampusKey;
  name: string;
  graphNode: string;
  snapDistanceM: number;
  distFromDepotM: number;
  twEarlyS: number;
  twLateS: number;
}

export interface PatrolConfig {
  fleet: {
    kRobots: number;
    speedMps: number;
    serviceTimeS: number;
    returnToDepot: boolean;
    maxRouteTimeS: number;
    kScenarios: number[];
    infeasibleK: number[];
  };
  depots: Record<CampusKey, { node: string; campus: string }>;
  patrolPoints: PatrolPointCfg[];
}

/** 巡检点运行时数据：配置 + 图节点 + 三维显示位（crosscheck 解析） */
export interface PatrolPointRuntime extends PatrolPointCfg {
  /**
   * 任务下达（开窗）时刻：机器狗接到该任务的瞬间。
   * 本阶段一狗一点、启动即接单 → 统一为 0；
   * 阶段四任务队列插入新任务时，取插入那一刻的仿真时间。
   */
  releaseS?: number;
  graphPos: [number, number];
  displayPos: [number, number];
  displayBuilding: string | null;
  displayOffsetM: number;
}

/** 建筑分类 + 巡检点候选（来自 point_classes.json） */
export interface PatrolCandidate {
  /** 建筑 id */
  id: string;
  name: string;
  campus: CampusKey;
  classId: string;
  classLabel: string;
  /** 停靠路网节点 */
  node: string;
  /**
   * 原算例巡检点实际使用的图节点（仅 active 有）。
   * 与 node 不同：node 是「离建筑最近的路网节点」，graphNode 是「巡检点真正停靠的节点」。
   * 求解必须优先用它，否则 10 个启用点里有 7 个会漂移 10~40 m。
   */
  graphNode: string | null;
  /** 标记摆放位置（已推到楼外，保证看得见） */
  marker: [number, number];
  /** 是否是当前算例启用的 10 个巡检点之一 */
  active: boolean;
  /** 对应巡检点名（仅 active 有） */
  pointName: string | null;
  /** 停靠点是否仍压在楼边（0~1.5 m 的门口位置） */
  insideBuilding: string | null;
  depthM: number;
  /** 封路后是否仍可达 */
  reachable: boolean;
}

/**
 * 控制台可选巡检点（建筑候选 + 求解所需字段）
 *
 * 一份数据同时服务三处：左侧列表渲染、三维标记、求解输入。
 */
export interface PatrolSelectablePoint {
  /** 建筑 id（选中态的键） */
  id: string;
  /** 列表显示名：原算例点用巡检点名，其余用建筑名 */
  name: string;
  buildingName: string;
  campus: CampusKey;
  campusName: string;
  classId: string;
  classLabel: string;
  /** 原算例 10 个之一 */
  active: boolean;
  /** 求解停靠节点：active 用 config 的 graph_node，其余用最近路网节点 */
  graphNode: string;
  /** 标记摆放位置（已推到楼外） */
  marker: [number, number];
  insideBuilding: string | null;
  depthM: number;
  reachable: boolean;
  /** 时间窗（秒）；未启用的候选点用 0 / 1500 兜底 */
  twEarlyS: number;
  twLateS: number;
  /** 任务下达时刻（= 开窗时刻）：本阶段统一 0，阶段四按任务插入时刻赋值 */
  releaseS: number;
  /** 是否来自 patrol.config.json 的真实时间窗 */
  hasWindow: boolean;
  /** 出发点沿路网到停靠节点的距离 */
  distFromDepotM: number;
}

export interface RouteStop {
  point: PatrolPointRuntime;
  arriveS: number;
  startS: number;
  leaveS: number;
  /** 到达前的等待秒数（时间窗未开） */
  waitS: number;
}

/** 路线的一段（depot→首站 或 站间），含几何与行驶秒数 */
export interface RouteLeg {
  line: [number, number][];
  length: number;
  /** 纯行驶秒数（不含让行停留） */
  travelS: number;
  /**
   * 让行停车点：距本段起点的弧长（米）。缺省 = 不让行。
   * 语义为「开到 holdAtM 处停住 holdS 秒，再继续开完剩下的距离」。
   */
  holdAtM?: number;
  /** 让行停留秒数（已计入后续站点时刻与 durationS） */
  holdS?: number;
}

export interface RobotRoute {
  campus: CampusKey;
  robotId: number;
  /** 本犬出发的车库节点 */
  depotNode: string;
  /** 车库显示名（「北校园二号出发点」） */
  depotLabel: string;
  stops: RouteStop[];
  /** 分段几何（与 stops 一一对应）；不包含返程段 */
  legs: RouteLeg[];
  /**
   * 返程段（末站 → depot）。只用于动画，**不计入 durationS / distanceM / legs**，
   * 所以 makespan 仍是纯巡检时长。
   */
  returnLeg: RouteLeg | null;
  /** 返程行驶秒数（= returnLeg.travelS），无返程时为 0 */
  returnTravelS: number;
  /** 路径几何（米制折线，含 depot 起点，不含返程） */
  path: [number, number][];
  distanceM: number;
  durationS: number;
}

export interface SolveResult {
  k: number;
  feasible: boolean;
  routes: RobotRoute[];
  makespanS: number;
  /** 硬违约：未选点 / 鸽笼 / 节点缺失 / 不可达 —— 无路线，禁止启动 */
  hardViolations: string[];
  /** 软违约：迟到 / 超单犬时长 —— 有路线，允许启动 */
  softViolations: string[];
  /** hard + soft，保持旧字段兼容 */
  violations: string[];
}

/**
 * 一台犬的派工（控制台用：一犬一点）
 *
 * 提供 agents 时，solvePatrol 走「分配」分支：每个校区把选中的点分给本校区犬，
 * 一犬最多一站；不再按校区分组串多点。数量与校区犬数一致由 UI 保证。
 */
export interface PatrolAgent {
  robotId: number;
  campus: CampusKey;
  /** 出发的车库节点（北校园第二台用 N168） */
  depotNode: string;
  /** 车库显示名 */
  depotLabel: string;
  /** 出发点复合键 `${campus}:${id}`（id 跨校区重复，必须带校区前缀） */
  depotId?: string;
}
