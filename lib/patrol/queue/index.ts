/**
 * 阶段四调度内核的对外出口
 *
 * 面板（app/patrol/ops）与 node 测试都只从这里 import，
 * 不直接摸内部文件，方便以后把内核搬进 Web Worker 时零改动。
 */
export { OpsKernel, OPS_DEFAULTS } from './kernel';
export type {
  OpsKernelOptions,
  OpsParams,
  OpsSnapshot,
  OpsMetrics,
  OpsTask,
  OpsRobotLeg,
  DepotSlotView,
  SubAreaView,
  AssignCandidateView,
  AssignTaskView,
  AssignBoardView,
  QueueTaskView,
  RobotView,
  RobotStatus,
  TaskState,
  TraceEvent,
} from './kernel';

export { LEVELS, MAX_LEVEL, levelMeta, EVENT_TEMPLATES, CLASS_BASE_LEVEL, CLASS_RATE_PER_HOUR, classRate, templatesOf, sampleTemplate, mulberry32, CAMPUS_ZH } from './events';
export type { LevelMeta, EventTemplate } from './events';

export { TaskQueue } from './priority-queue';
export type { QueueKey, QueueEntry } from './priority-queue';
export { MultiLevelQueue } from './multi-level';
export type { LeveledTask, AgingEvent } from './multi-level';
export { DedupWindow, fnv1a } from './dedup';
export { RingLog } from './ring-log';
export type { TraceRecord } from './ring-log';
export { PatrolHistory, historyCsv, historyClock } from './history';
export type {
  HistoryRecord,
  HistoryTimeKey,
  HistoryPointKey,
  HistoryFilter,
  PatrolHistoryOptions,
  PatrolHistoryStats,
} from './history';
export { ASSIGN_WEIGHTS, assignByHeap, priorityCompare, scoreCandidate, rankCandidates } from './assign';
export type {
  AssignWeights,
  AssignTaskInput,
  AssignDogInput,
  AssignCandidate,
  AssignDecision,
  AssignContext,
} from './assign';
