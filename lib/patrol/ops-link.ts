/**
 * 跨页联动通道：调度台（/patrol/ops）↔ 校园地图（/patrol）
 *
 * 为什么用 BroadcastChannel 而不是 SharedWorker / WebSocket：
 *   - 两个页面本来就同源同浏览器，课上演示只开两个标签页；
 *   - 不需要服务端，关掉调度台标签页后链路自然断开；
 *   - 消息是结构化克隆，快照（纯数据）可以直接过。
 *
 * 可靠性：**只靠 beforeunload 是不够的**——标签页崩溃、被强杀、
 * 电脑休眠都不会触发它。所以真正的离线判定是「心跳超时」：
 * 调度台每 OPS_HEARTBEAT_MS 发一条 heartbeat，地图侧超过 OPS_TIMEOUT_MS
 * 没收到就把自己切回本地模式。bye 消息只是让常见关页路径快一点。
 *
 * 本文件不碰 DOM（除了 BroadcastChannel 这个全局构造器），
 * 心跳判定抽成 LinkMonitor 纯类，node 里可以直接单测。
 */

import type { OpsSnapshot } from './queue';
import type { CampusKey } from './types';

/** 频道名：调度台与地图必须用同一个；改名等于断开旧页面 */
export const OPS_CHANNEL_NAME = 'gxu-campus-patrol/ops-link/v1';

/** 心跳间隔（毫秒） */
export const OPS_HEARTBEAT_MS = 1000;

/**
 * 离线超时（毫秒）。取 3.5 个心跳周期：
 * 单个丢包/主线程卡顿不会误判，真正的关闭最迟 3.5 s 内被发现。
 */
export const OPS_TIMEOUT_MS = 3500;

/** 地图侧轮询超时的间隔 */
export const OPS_POLL_MS = 250;

export type OpsLinkRole = 'ops' | 'map';
export type LinkState = 'online' | 'offline';

interface Base {
  /** 发送方标签页 id（同一页面多次实例也不同） */
  from: string;
  /** 发送时刻（发送方的 Date.now，仅用于调试） */
  at: number;
}

export interface OpsHelloMessage extends Base {
  type: 'hello';
  role: OpsLinkRole;
}

export interface OpsHeartbeatMessage extends Base {
  type: 'heartbeat';
  tS: number;
  running: boolean;
  speed: number;
  robotCount: number;
  /** 用户已结束本轮调度；旧消息可能没有该字段，按 false 处理 */
  ended?: boolean;
}

export interface OpsSnapshotMessage extends Base {
  type: 'snapshot';
  snap: OpsSnapshot;
  running: boolean;
  speed: number;
  ended?: boolean;
}

export interface OpsByeMessage extends Base {
  type: 'bye';
}

export const OPS_MIN_SPEED = 1;
export const OPS_MAX_SPEED = 10;

export type OpsControlAction = 'start' | 'pause' | 'resume' | 'stop' | 'setSpeed' | 'deploy' | 'recall';

export interface OpsControl {
  action: OpsControlAction;
  /** setSpeed 必填，范围与地图一致：1~10× */
  speed?: number;
  /** deploy/recall 必填：出发点复合键 `${campus}:${id}` */
  depotId?: string;
}

/** 地图 → 调度台：真正修改后端运行态，而不是只改地图 UI */
export interface OpsControlMessage extends Base, OpsControl {
  type: 'control';
}

export interface OpsControlState {
  running: boolean;
  ended: boolean;
  speed: number;
}

/** 后端共用的纯状态迁移；start 在已结束后表示重新开始 */
export function reduceOpsControl(state: OpsControlState, control: OpsControl): OpsControlState {
  switch (control.action) {
    case 'start':
      return { ...state, running: true, ended: false };
    case 'pause':
      return state.ended ? state : { ...state, running: false };
    case 'resume':
      return state.ended ? state : { ...state, running: true };
    case 'stop':
      return { ...state, running: false, ended: true };
    case 'setSpeed':
      return typeof control.speed === 'number' && Number.isFinite(control.speed)
        ? { ...state, speed: Math.max(OPS_MIN_SPEED, Math.min(OPS_MAX_SPEED, control.speed)) }
        : state;
    case 'deploy':
    case 'recall':
      // 投放/回收只改车队，不改运行态（running/ended/speed 原样）
      return state;
  }
}

/** 地图 → 调度台：请求一条应急（自定义点位/级别）。当前 UI 走不到，留给后续扩展 */
export interface OpsInjectMessage extends Base {
  type: 'inject';
  campus: CampusKey;
  pointId: string;
  level: number;
  label: string;
}

export type OpsLinkMessage =
  | OpsHelloMessage
  | OpsHeartbeatMessage
  | OpsSnapshotMessage
  | OpsByeMessage
  | OpsInjectMessage
  | OpsControlMessage;

/** 消息类型守门员：BroadcastChannel 里可能是任意别的页面的数据 */
export function isOpsLinkMessage(raw: unknown): raw is OpsLinkMessage {
  if (typeof raw !== 'object' || raw === null) return false;
  const m = raw as { type?: unknown; from?: unknown; at?: unknown };
  if (typeof m.from !== 'string' || typeof m.at !== 'number') return false;
  switch (m.type) {
    case 'hello':
      return (raw as OpsHelloMessage).role === 'ops' || (raw as OpsHelloMessage).role === 'map';
    case 'heartbeat':
      return typeof (raw as OpsHeartbeatMessage).tS === 'number';
    case 'snapshot':
      return typeof (raw as OpsSnapshotMessage).snap === 'object' && (raw as OpsSnapshotMessage).snap !== null;
    case 'bye':
      return true;
    case 'control': {
      const control = raw as OpsControlMessage;
      if (!['start', 'pause', 'resume', 'stop', 'setSpeed', 'deploy', 'recall'].includes(control.action)) return false;
      if (control.action === 'deploy' || control.action === 'recall') {
        return typeof control.depotId === 'string' && control.depotId.length > 0;
      }
      if (control.action !== 'setSpeed') return true;
      return (
        typeof control.speed === 'number' &&
        Number.isFinite(control.speed) &&
        control.speed >= OPS_MIN_SPEED &&
        control.speed <= OPS_MAX_SPEED
      );
    }
    case 'inject':
      return typeof (raw as OpsInjectMessage).pointId === 'string';
    default:
      return false;
  }
}

/**
 * 心跳判定（纯逻辑，可单测）
 *
 * - 从未收到心跳 → offline
 * - 最近一次收到距今 ≤ timeoutMs → online
 * - 否则 offline
 */
export class LinkMonitor {
  private readonly timeoutMs: number;
  private lastSeenAt: number | null = null;
  private lastRunning = true;
  private stateValue: LinkState = 'offline';

  constructor(timeoutMs: number = OPS_TIMEOUT_MS) {
    this.timeoutMs = Math.max(1, timeoutMs);
  }

  get lastSeen(): number | null {
    return this.lastSeenAt;
  }

  get state(): LinkState {
    return this.stateValue;
  }

  /** 收到心跳/快照就记一次；暂停是有效在线状态，不参与 running 超时 */
  markSeen(now: number, running = true): boolean {
    const changed = this.stateValue !== 'online';
    this.lastSeenAt = now;
    this.lastRunning = running;
    this.stateValue = 'online';
    return changed;
  }

  /** running 超时才判离线；paused 在后台定时器被节流时仍保持接管 latch */
  poll(now: number): { state: LinkState; changed: boolean } {
    const next: LinkState =
      this.lastSeenAt !== null && (!this.lastRunning || now - this.lastSeenAt <= this.timeoutMs) ? 'online' : 'offline';
    const changed = next !== this.stateValue;
    this.stateValue = next;
    return { state: next, changed };
  }

  /** 正常收到 bye：立刻置离线，返回是否发生变化 */
  forceOffline(): boolean {
    const changed = this.stateValue !== 'offline';
    this.lastSeenAt = null;
    this.lastRunning = true;
    this.stateValue = 'offline';
    return changed;
  }

  reset(): void {
    this.lastSeenAt = null;
    this.lastRunning = true;
    this.stateValue = 'offline';
  }
}

/** 纯函数版：给「一次判定」用（UI 里读一眼当前状态） */
export function heartbeatState(
  lastSeenAt: number | null,
  now: number,
  timeoutMs: number = OPS_TIMEOUT_MS,
  running = true,
): LinkState {
  if (lastSeenAt === null) return 'offline';
  if (!running) return 'online';
  return now - lastSeenAt <= Math.max(1, timeoutMs) ? 'online' : 'offline';
}

function makeTabId(prefix: string): string {
  const rnd = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${rnd}`;
}

function openChannel(name: string): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    return new BroadcastChannel(name);
  } catch {
    return null;
  }
}

export interface OpsBroadcastMeta {
  tS: number;
  running: boolean;
  speed: number;
  robotCount: number;
  ended?: boolean;
}

/**
 * 调度台侧的广播端。
 * 生命周期跟着页面走：组件挂载时 new，卸载时 close()（会先发 bye）。
 */
export class OpsBroadcaster {
  readonly tabId: string;
  private readonly channel: BroadcastChannel | null;
  private readonly onControl?: (control: OpsControlMessage) => void;
  private readonly onMessage: (ev: MessageEvent) => void;

  constructor(channelName: string = OPS_CHANNEL_NAME, onControl?: (control: OpsControlMessage) => void) {
    this.tabId = makeTabId('ops');
    this.onControl = onControl;
    this.channel = openChannel(channelName);
    this.onMessage = (ev: MessageEvent) => {
      const raw: unknown = ev.data;
      if (!isOpsLinkMessage(raw) || raw.from === this.tabId) return;
      if (raw.type === 'control') this.onControl?.(raw);
      // 地图后打开时立即回握手，不必等下一帧快照
      if (raw.type === 'hello' && raw.role === 'map') this.hello();
    };
    this.channel?.addEventListener('message', this.onMessage);
  }

  get supported(): boolean {
    return this.channel !== null;
  }

  hello(): void {
    this.post({ type: 'hello', from: this.tabId, at: Date.now(), role: 'ops' });
  }

  publishSnapshot(snap: OpsSnapshot, meta: OpsBroadcastMeta): void {
    this.post({
      type: 'snapshot',
      from: this.tabId,
      at: Date.now(),
      snap,
      running: meta.running,
      speed: meta.speed,
      ended: meta.ended ?? false,
    });
  }

  heartbeat(meta: OpsBroadcastMeta): void {
    this.post({
      type: 'heartbeat',
      from: this.tabId,
      at: Date.now(),
      tS: meta.tS,
      running: meta.running,
      speed: meta.speed,
      robotCount: meta.robotCount,
      ended: meta.ended ?? false,
    });
  }

  close(): void {
    this.post({ type: 'bye', from: this.tabId, at: Date.now() });
    this.channel?.removeEventListener('message', this.onMessage);
    try {
      this.channel?.close();
    } catch {
      /* 已经关了 */
    }
  }

  private post(msg: OpsLinkMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      /* 关闭竞态：忽略 */
    }
  }
}

export interface OpsReceiverOptions {
  channelName?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** 注入时钟，便于测试；默认 Date.now */
  now?: () => number;
  onSnapshot?: (snap: OpsSnapshot, meta: { running: boolean; speed: number; from: string }) => void;
  onStateChange?: (state: LinkState) => void;
}

/**
 * 地图侧的订阅端。
 * start() 会握手（hello）+ 起一个 250 ms 的轮询做超时判定；
 * 状态只在 online ↔ offline 翻转时回调一次，避免每帧抖 UI。
 */
export class OpsReceiver {
  readonly tabId: string;
  private readonly channel: BroadcastChannel | null;
  private readonly monitor: LinkMonitor;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly opts: OpsReceiverOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private readonly onMessage: (ev: MessageEvent) => void;

  constructor(opts: OpsReceiverOptions = {}) {
    this.opts = opts;
    this.tabId = makeTabId('map');
    this.now = opts.now ?? (() => Date.now());
    this.monitor = new LinkMonitor(opts.timeoutMs ?? OPS_TIMEOUT_MS);
    this.pollMs = Math.max(50, opts.pollMs ?? OPS_POLL_MS);
    this.channel = openChannel(opts.channelName ?? OPS_CHANNEL_NAME);
    this.onMessage = (ev: MessageEvent) => this.handle(ev.data);
  }

  get supported(): boolean {
    return this.channel !== null;
  }

  get state(): LinkState {
    return this.monitor.state;
  }

  get lastSeen(): number | null {
    return this.monitor.lastSeen;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.channel?.addEventListener('message', this.onMessage);
    this.post({ type: 'hello', from: this.tabId, at: this.now(), role: 'map' });
    this.timer = setInterval(() => this.tick(), this.pollMs);
  }

  /** 地图 → 后端控制。start() 已用于启动订阅，因此“开始仿真”命名为 startOps() */
  control(action: OpsControlAction, speed?: number, depotId?: string): void {
    const msg: OpsControlMessage = { type: 'control', from: this.tabId, at: this.now(), action, speed, depotId };
    if (isOpsLinkMessage(msg)) this.post(msg);
  }

  startOps(): void {
    this.control('start');
  }

  pause(): void {
    this.control('pause');
  }

  resume(): void {
    this.control('resume');
  }

  stop(): void {
    this.control('stop');
  }

  setSpeed(speed: number): void {
    this.control('setSpeed', speed);
  }

  /** 地图投放面板 → 后端：在空闲出发点投放一只新犬 */
  deploy(depotId: string): void {
    this.control('deploy', undefined, depotId);
  }

  /** 地图投放面板 → 后端：回收该口回场最晚的一只停驻犬 */
  recall(depotId: string): void {
    this.control('recall', undefined, depotId);
  }

  /** 立刻判一次（比如窗口重新获得焦点时） */
  tick(): void {
    const { state, changed } = this.monitor.poll(this.now());
    if (changed) this.opts.onStateChange?.(state);
  }

  dispose(): void {
    this.started = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.channel?.removeEventListener('message', this.onMessage);
    try {
      this.channel?.close();
    } catch {
      /* 已关闭 */
    }
    this.monitor.reset();
  }

  private handle(raw: unknown): void {
    if (!isOpsLinkMessage(raw)) return;
    if (raw.from === this.tabId) return;
    if (raw.type === 'hello') {
      // 只认调度台的握手；地图之间的 hello 不参与在线判定
      if (raw.role !== 'ops') return;
      this.beat(false);
      return;
    }
    if (raw.type === 'bye') {
      // 正常关页：立刻离线，不必等超时
      if (this.monitor.forceOffline()) this.opts.onStateChange?.('offline');
      return;
    }
    if (raw.type !== 'heartbeat' && raw.type !== 'snapshot') return;
    if (raw.ended === true) {
      // “结束”不是“暂停”：后端页面仍广播已结束状态，但地图立即回本地模式
      if (this.monitor.forceOffline()) this.opts.onStateChange?.('offline');
      return;
    }
    // heartbeat / snapshot 都刷新在线时间；paused 不做超时退出
    this.beat(raw.running);
    if (raw.type === 'snapshot') {
      this.opts.onSnapshot?.(raw.snap, { running: raw.running, speed: raw.speed, from: raw.from });
    }
  }

  /** 记一次心跳，必要时通知状态翻转 */
  private beat(running: boolean): void {
    if (this.monitor.markSeen(this.now(), running)) this.opts.onStateChange?.('online');
  }

  private post(msg: OpsLinkMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      /* 关闭竞态：忽略 */
    }
  }
}
