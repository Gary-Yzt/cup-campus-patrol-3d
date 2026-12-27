/**
 * 多四足机器人校园巡检（VRPTW）—— 公共出口
 */
export type {
  CampusKey,
  CampusMeta,
  Building3d,
  Venue3d,
  TreePoint,
  RoadSeg,
  GraphNode,
  GraphEdge,
  CampusGraph,
  PatrolPointCfg,
  PatrolConfig,
  PatrolPointRuntime,
  PatrolCandidate,
  PatrolSelectablePoint,
  PatrolAgent,
  RouteStop,
  RouteLeg,
  RobotRoute,
  SolveResult,
} from './types';
export { loadPatrolDataset, toThree, type PatrolDataset } from './data';
export {
  buildPatrolCatalog,
  resolvePatrolPoints,
  defaultSelection,
  initialSelection,
  trimSelection,
  dogCounts,
  selectionQuota,
  buildAgents,
  groupCatalog,
  DEFAULT_TW_EARLY_S,
  DEFAULT_TW_LATE_S,
  CONSOLE_TW_EARLY_S,
  type CampusGroup,
  type DepotInfo,
} from './catalog';
export { createBuildingMeshes, createBuildingOutlines, BUILDING_COLORS, BUILDING_LABELS } from './buildings';
export {
  createRoadMeshes,
  createPavedMeshes,
  createRoadLines,
  roadWidth,
  roadStyle,
  hasRoadCurb,
  ROAD_RENDER_ORDER,
  PAVING_RENDER_ORDER,
} from './roads';
export {
  collectPavingPlan,
  PAVING_CAMPUS_KEYS,
  type PavingPlan,
  type PavingPatch,
  type PavingEdgeStatus,
  type PavingStats,
  type PavingPoint,
} from './paving';
export { createPavingPatchMeshes } from './paving-mesh';
export {
  createVenueMeshes,
  createCourtyardPaving,
  createTreesFromPolygons,
  buildTreeInstances,
  createTexturedVenues,
  type TexturedVenueEntry,
  VENUE_COLORS,
  VENUE_LABELS,
} from './venues';
export { treeParts, treeTriangles, disposeTreeParts, type TreePart } from './tree-model';
export { TREE_MODEL_PARTS, TREE_MODEL_HEIGHT_M } from './tree-model-data';
export { loadTexturedVenues, type TexturedVenues, type PlazaRect } from './venue-textures';
export { loadBuildingMaterials, type BuildingMaterials, type BuildingMaterialEntry } from './materials';
export { createGround, createCampusLabels } from './grounds';
export { loadRobotTemplate, createRobot, ROBOT_COLORS, type RobotRig } from './robot';
export { createBuildingLabelLayer, type BuildingLabelLayer } from './labels';
export { solvePatrol, shortestPath } from './routes';
export {
  STUDENT_QUOTA,
  STUDENT_SPEED,
  STUDENT_AVOID,
  STUDENT_MODEL_IDS,
  buildStudentPlan,
  buildStudentWalkNetwork,
  createStudentStates,
  advanceStudents,
  studentCountOf,
  walkableRoads,
  linkAt,
  orientLink,
  stadiumLoop,
  footprintObb,
  pointInRing,
  type StudentDensity,
  type StudentMode,
  type StudentModelId,
  type StudentSpec,
  type StudentState,
  type WalkRoad,
  type WalkLink,
  type StudentWalkNetwork,
} from './students';
export { StudentLayer, loadStudentTemplates, type StudentTemplates } from './students-view';
export {
  createPatrolScene,
  type PatrolScene,
  type PatrolHudState,
  type RobotHudState,
  type RobotStatus,
  type PatrolSceneOptions,
  type RoutePlannerMode,
  type RouteCompare,
  type RouteCompareSummary,
} from './scene';
export {
  ASTAR_DEFAULT_WEIGHTS,
  RISK_PENALTY,
  AStarPlanner,
  minPerMeterOf,
  pickDemoRiskEdges,
  pickDemoRiskEdgesByCampus,
  type PathFinder,
  type CostWeights,
  type CostBreakdown,
  type CostResult,
  type AStarResult,
  type AStarOptions,
  type DemoRiskLeg,
} from './astar';

export {
  resolveTeam,
  detectConflicts,
  minGap,
  poseAt,
  applyHold,
  sidestepOffsetAt,
  lateralLimitM,
  turnKindAt,
  TEAM_DEFAULTS,
  type TeamConflict,
  type TeamParams,
  type TeamResolution,
  type TeamSidestep,
  type TeamYield,
  type ConflictKind,
} from './team';

// 跨页联动：调度台（/patrol/ops）→ 地图（/patrol）
export {
  OPS_CHANNEL_NAME,
  OPS_HEARTBEAT_MS,
  OPS_TIMEOUT_MS,
  OPS_POLL_MS,
  LinkMonitor,
  OpsBroadcaster,
  OpsReceiver,
  heartbeatState,
  isOpsLinkMessage,
  type LinkState,
  type OpsLinkMessage,
  type OpsLinkRole,
  type OpsBroadcastMeta,
  type OpsReceiverOptions,
  type OpsSnapshotMessage,
  type OpsHeartbeatMessage,
} from './ops-link';
export { OpsFollower, legYaw, type FollowPose, type OpsFollowOptions } from './ops-follow';
export { ChainHashMap, type HashStats, type ChainHashMapOptions } from './hash-table';
export { BPlusTree, type KeyCompare, type BPlusStats } from './bplus-tree';
export {
  buildPointIndex,
  sensorsOfClass,
  EVENT_KIND_SENSOR,
  type PointMeta,
} from './point-index';
export { MaxHeap, heapSort, type HeapCompare } from './heap';
export {
  ASSIGN_WEIGHTS,
  assignByHeap,
  priorityCompare,
  scoreCandidate,
  rankCandidates,
  type AssignWeights,
  type AssignTaskInput,
  type AssignDogInput,
  type AssignCandidate,
  type AssignDecision,
  type AssignContext,
} from './queue/assign';
