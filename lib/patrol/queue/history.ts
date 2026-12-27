/**
 * 巡检历史索引（阶段十·功能三）：B+ 树时间索引 + 点位索引
 *
 * 调度日志本身仍写进 4096 条的环形缓冲；这里旁路记下完整巡检历史：
 *   - 时间树：键 (atS, seq)，值 HistoryRecord；
 *   - 点位树：键 (pointId, atS, seq)，值是同一个 HistoryRecord 对象，只放带 pointId 的记录。
 * 点位在写入那一刻由内核从任务表取到，避免已清理（prune）任务事后查不到。
 * 纯 TS，不使用随机数与系统时钟。
 */

import type { CampusKey } from '../types';
import type { TraceEvent } from './kernel';
import { BPlusTree, type BPlusStats } from '../bplus-tree';

export interface HistoryRecord {
  seq: number;
  atS: number;
  kind: string;
  detail: string;
  campus?: CampusKey;
  taskId?: string;
  robotId?: number;
  level?: number;
  pointId?: string;
  pointName?: string;
}

export type HistoryTimeKey = [number, number];
export type HistoryPointKey = [string, number, number];

export interface HistoryFilter {
  /** 命中其一即保留 */
  kinds?: string[];
  campus?: CampusKey;
  robotId?: number;
}

export interface PatrolHistoryOptions {
  /** B+ 树阶，默认 8 */
  order?: number;
  /** 最多保留记录数，默认 20000，必须 ≥ 2 */
  maxRecords?: number;
}

export interface PatrolHistoryStats {
  records: number;
  evicted: number;
  maxRecords: number;
  time: BPlusStats;
  point: BPlusStats;
}

function compareTime(a: HistoryTimeKey, b: HistoryTimeKey): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return 0;
}

function comparePoint(a: HistoryPointKey, b: HistoryPointKey): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

function matchesFilter(rec: HistoryRecord, filter?: HistoryFilter): boolean {
  if (!filter) return true;
  if (filter.kinds !== undefined && !filter.kinds.includes(rec.kind)) return false;
  if (filter.campus !== undefined && rec.campus !== filter.campus) return false;
  if (filter.robotId !== undefined && rec.robotId !== filter.robotId) return false;
  return true;
}

export class PatrolHistory {
  private readonly timeTree: BPlusTree<HistoryTimeKey, HistoryRecord>;
  private readonly pointTree: BPlusTree<HistoryPointKey, HistoryRecord>;
  private readonly maxRecordsValue: number;
  private evictedCount = 0;

  constructor(opts: PatrolHistoryOptions = {}) {
    const maxRecords = opts.maxRecords ?? 20000;
    if (!Number.isInteger(maxRecords) || maxRecords < 2) {
      throw new RangeError(`PatrolHistory maxRecords 必须是大于等于 2 的整数，收到 ${String(maxRecords)}`);
    }
    this.maxRecordsValue = maxRecords;
    const order = opts.order ?? 8;
    this.timeTree = new BPlusTree<HistoryTimeKey, HistoryRecord>({ order, compare: compareTime });
    this.pointTree = new BPlusTree<HistoryPointKey, HistoryRecord>({ order, compare: comparePoint });
  }

  get size(): number {
    return this.timeTree.size;
  }

  push(rec: TraceEvent, task?: { pointId: string; pointName: string } | null): void {
    const out = { ...rec } as HistoryRecord;
    if (rec.taskId !== undefined && task) {
      out.pointId = task.pointId;
      out.pointName = task.pointName;
    }
    const timeKey: HistoryTimeKey = [rec.atS, rec.seq];
    this.timeTree.set(timeKey, out);
    if (out.pointId !== undefined) {
      this.pointTree.set([out.pointId, rec.atS, rec.seq], out);
    }
    while (this.timeTree.size > this.maxRecordsValue) {
      const oldest = this.timeTree.first();
      if (!oldest) break;
      const [key, record] = oldest;
      this.timeTree.delete(key);
      if (record.pointId !== undefined) {
        this.pointTree.delete([record.pointId, record.atS, record.seq]);
      }
      this.evictedCount++;
    }
  }

  clear(): void {
    this.timeTree.clear();
    this.pointTree.clear();
    this.evictedCount = 0;
  }

  range(t0: number, t1: number, filter?: HistoryFilter): HistoryRecord[] {
    const out: HistoryRecord[] = [];
    if (t0 > t1) return out;
    this.timeTree.forEachFrom([t0, -Infinity], (key, rec) => {
      if (key[0] > t1) return false;
      if (matchesFilter(rec, filter)) out.push(rec);
      return;
    });
    return out;
  }

  byPoint(pointId: string, t0 = 0, t1 = Infinity, filter?: HistoryFilter): HistoryRecord[] {
    const out: HistoryRecord[] = [];
    if (t0 > t1) return out;
    this.pointTree.forEachFrom([pointId, t0, -Infinity], (key, rec) => {
      if (key[0] !== pointId || key[1] > t1) return false;
      if (matchesFilter(rec, filter)) out.push(rec);
      return;
    });
    return out;
  }

  stats(): PatrolHistoryStats {
    return {
      records: this.timeTree.size,
      evicted: this.evictedCount,
      maxRecords: this.maxRecordsValue,
      time: this.timeTree.stats(),
      point: this.pointTree.stats(),
    };
  }

  checkInvariants(): void {
    this.timeTree.checkInvariants();
    this.pointTree.checkInvariants();
    let withPoint = 0;
    this.timeTree.forEach((_key, rec) => {
      if (rec.pointId !== undefined) withPoint++;
    });
    if (withPoint !== this.pointTree.size) {
      throw new Error(`不变量违反：点位树条数=${this.pointTree.size}，带 pointId 的记录数=${withPoint}`);
    }
    this.pointTree.forEach((key, rec) => {
      if (key[0] !== rec.pointId || key[1] !== rec.atS || key[2] !== rec.seq) {
        throw new Error('不变量违反：点位树键与记录字段不一致');
      }
    });
  }
}

export function historyClock(atS: number): string {
  const t = Math.max(0, Math.floor(atS));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const CAMPUS_LABEL: Record<CampusKey, string> = {
  north: '北校园',
  south: '南校园',
  east: '东校园',
};

function csvField(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function historyCsv(rows: HistoryRecord[]): string {
  const lines: string[] = [
    '序号,仿真秒,时钟,种类,任务号,点位编号,点位名称,校区,执行犬,级别,说明',
  ];
  for (const r of rows) {
    const campus = r.campus !== undefined ? (CAMPUS_LABEL[r.campus] ?? '') : '';
    const fields = [
      String(r.seq),
      r.atS.toFixed(3),
      historyClock(r.atS),
      r.kind,
      r.taskId ?? '',
      r.pointId ?? '',
      r.pointName ?? '',
      campus,
      r.robotId !== undefined ? `#${r.robotId + 1}` : '',
      r.level !== undefined ? `L${r.level}` : '',
      r.detail,
    ];
    lines.push(fields.map((f) => csvField(f)).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
