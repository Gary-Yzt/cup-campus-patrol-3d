'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  historyClock,
  historyCsv,
  type HistoryFilter,
  type HistoryRecord,
  type PatrolHistory,
} from '@/lib/patrol/queue';
import type { CampusKey, PatrolSelectablePoint } from '@/lib/patrol/types';
import { KIND_COLOR } from './ops-panels';

const KIND_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: '全部种类' },
  { value: 'done', label: '处置完成 done' },
  { value: 'arrive', label: '到达 arrive' },
  { value: 'dispatch', label: '派单 dispatch' },
  { value: 'gen', label: '自动生成 gen' },
  { value: 'inject', label: '手动注入 inject' },
  { value: 'preempt', label: '应急抢占 preempt' },
  { value: 'suspend', label: '挂起 suspend' },
  { value: 'resume', label: '恢复 resume' },
  { value: 'dedup', label: '去重合并 dedup' },
  { value: 'age', label: '升级 age' },
  { value: 'violate', label: '违约 violate' },
];

function parseClockText(text: string): number | null {
  const s = text.trim();
  if (s === '') return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const sec = Number(s);
    return Number.isFinite(sec) ? sec : null;
  }
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const se = Number(m[3]);
  if (!Number.isFinite(h) || mi > 59 || se > 59) return null;
  return h * 3600 + mi * 60 + se;
}

interface QueryInfo {
  t0: number;
  t1: number;
  pointId: string;
  kind: string;
}

export function OpsHistory({
  history,
  nowS,
  points,
}: {
  history: PatrolHistory | null;
  nowS: number;
  points: PatrolSelectablePoint[];
}) {
  const [fromText, setFromText] = useState('00:00:00');
  const [toText, setToText] = useState('00:00:00');
  const [toEdited, setToEdited] = useState(false);
  const [pointId, setPointId] = useState('');
  const [kind, setKind] = useState('');
  const [rows, setRows] = useState<HistoryRecord[]>([]);
  const [queryInfo, setQueryInfo] = useState<QueryInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const autoHistoryRef = useRef<PatrolHistory | null>(null);
  const prevRecordCountRef = useRef(0);

  const pointOptions = useMemo(() => {
    const rank: Record<CampusKey, number> = { north: 0, south: 1, east: 2 };
    return points.slice().sort((a, b) => rank[a.campus] - rank[b.campus]);
  }, [points]);

  const runQuery = useCallback(
    (t0: number, t1: number, pid: string, k: string) => {
      if (!history) return;
      const filter: HistoryFilter | undefined = k !== '' ? { kinds: [k] } : undefined;
      const res = pid !== '' ? history.byPoint(pid, t0, t1, filter) : history.range(t0, t1, filter);
      setRows(res);
      setQueryInfo({ t0, t1, pointId: pid, kind: k });
      setError(null);
    },
    [history],
  );

  // 「止」在用户没改过之前一直跟着当前仿真时钟走（派生显示，不在 effect 里同步 setState）
  const shownToText = toEdited ? toText : historyClock(nowS);
  const st = history ? history.stats() : null;
  const recordCount = st ? st.records : 0;

  // 历史条数比上一次渲染少了（例如内核重置清空历史）：清掉旧结果，不因此每帧重查
  useEffect(() => {
    const prev = prevRecordCountRef.current;
    prevRecordCountRef.current = recordCount;
    if (recordCount < prev) {
      setTimeout(() => {
        setRows([]);
        setQueryInfo(null);
        setError(null);
      }, 0);
    }
  }, [recordCount]);

  // 首次拿到 history 时自动查一次「最近 1 小时、全部点位」；之后只在用户查询/快捷按钮时重查
  useEffect(() => {
    if (!history || autoHistoryRef.current === history) return;
    autoHistoryRef.current = history;
    const t1 = Math.max(0, nowS);
    const t0 = Math.max(0, t1 - 3600);
    setTimeout(() => {
      if (autoHistoryRef.current !== history) return;
      setFromText(historyClock(t0));
      setToText(historyClock(t1));
      const res = history.range(t0, t1);
      setRows(res);
      setQueryInfo({ t0, t1, pointId: '', kind: '' });
      setError(null);
    }, 0);
  }, [history, nowS]);

  const doQuery = useCallback(() => {
    const t0 = parseClockText(fromText);
    const t1 = parseClockText(shownToText);
    if (t0 === null || t1 === null) {
      setError('时间格式应为 时:分:秒');
      return;
    }
    if (t0 > t1) {
      setError('起始时间晚于结束时间');
      return;
    }
    runQuery(t0, t1, pointId, kind);
  }, [fromText, shownToText, pointId, kind, runQuery]);

  const quickRange = useCallback(
    (seconds: number | null) => {
      const t1 = Math.max(0, nowS);
      const t0 = seconds === null ? 0 : Math.max(0, t1 - seconds);
      setFromText(historyClock(t0));
      setToText(historyClock(t1));
      // 快捷按钮不冻结「止」：点过后仍继续跟着当前仿真时钟走
      setToEdited(false);
      runQuery(t0, t1, pointId, kind);
    },
    [nowS, pointId, kind, runQuery],
  );

  const exportCsv = useCallback(() => {
    if (rows.length === 0) return;
    const blob = new Blob([historyCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'patrol-history.csv';
    a.click();
    URL.revokeObjectURL(url);
  }, [rows]);

  const shownRows = rows.length > 200 ? rows.slice(0, 200) : rows;
  const selectedPointName =
    queryInfo && queryInfo.pointId !== ''
      ? (points.find((p) => p.id === queryInfo.pointId)?.name ?? '')
      : '';

  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border border-zinc-800 bg-zinc-900/60 text-[10px]">
      <header className="flex shrink-0 items-baseline gap-2 border-b border-zinc-800 px-2.5 py-1.5">
        <span className="text-[12px] font-semibold text-zinc-100">巡检历史 · B+ 树索引</span>
        <span className="truncate text-[10px] text-zinc-500">环形日志之外的完整历史 · 时间索引加点位索引</span>
      </header>

      <div className="shrink-0 border-b border-zinc-800 px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-zinc-500">时段</span>
          <label className="flex items-center gap-1 text-zinc-500">
            起
            <input
              aria-label="历史起始时间"
              value={fromText}
              onChange={(e) => setFromText(e.target.value)}
              className="w-[68px] rounded border border-zinc-700 bg-zinc-950 px-1 py-0.5 font-mono text-[10px] text-zinc-200"
            />
          </label>
          <label className="flex items-center gap-1 text-zinc-500">
            止
            <input
              aria-label="历史结束时间"
              value={shownToText}
              onChange={(e) => {
                setToEdited(true);
                setToText(e.target.value);
              }}
              className="w-[68px] rounded border border-zinc-700 bg-zinc-950 px-1 py-0.5 font-mono text-[10px] text-zinc-200"
            />
          </label>
          <button
            type="button"
            onClick={() => quickRange(300)}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
          >
            最近 5 分钟
          </button>
          <button
            type="button"
            onClick={() => quickRange(3600)}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
          >
            最近 1 小时
          </button>
          <button
            type="button"
            onClick={() => quickRange(21600)}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
          >
            最近 6 小时
          </button>
          <button
            type="button"
            onClick={() => quickRange(null)}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
          >
            全部
          </button>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <select
            aria-label="历史点位"
            value={pointId}
            onChange={(e) => setPointId(e.target.value)}
            className="max-w-[150px] rounded border border-zinc-700 bg-zinc-950 px-1 py-0.5 text-[10px] text-zinc-200"
          >
            <option value="">全部点位</option>
            {pointOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.id}
              </option>
            ))}
          </select>
          <select
            aria-label="历史种类"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            className="rounded border border-zinc-700 bg-zinc-950 px-1 py-0.5 text-[10px] text-zinc-200"
          >
            {KIND_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={doQuery}
            className="rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-500"
          >
            查询
          </button>
          <button
            type="button"
            onClick={exportCsv}
            disabled={rows.length === 0}
            className="rounded border border-zinc-700 px-2 py-0.5 text-[10px] text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:text-zinc-600"
          >
            导出 CSV
          </button>
          {error && <span className="text-rose-400">{error}</span>}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-zinc-800 px-2.5 py-1 text-[10px] text-zinc-400">
        <span>
          共 {rows.length} 条
          {queryInfo && (
            <>
              {' '}
              · {historyClock(queryInfo.t0)} ~ {historyClock(queryInfo.t1)}
            </>
          )}
        </span>
        {queryInfo && queryInfo.pointId !== '' && (
          <span>
            点位：{selectedPointName}（{queryInfo.pointId}）
          </span>
        )}
        {rows.length > 200 && <span className="text-amber-400">仅显示前 200 条，导出 CSV 含全部</span>}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        <table className="w-full border-collapse text-left font-mono text-[10px]">
          <thead className="sticky top-0 bg-zinc-900 text-zinc-500">
            <tr>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">时间</th>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">种类</th>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">任务号</th>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">点位</th>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">犬</th>
              <th className="whitespace-nowrap px-1 py-0.5 font-normal">说明</th>
            </tr>
          </thead>
          <tbody>
            {shownRows.map((r) => (
              <tr key={r.seq} className="border-b border-zinc-800/40">
                <td className="whitespace-nowrap px-1 py-0.5 tabular-nums text-zinc-500">
                  {historyClock(r.atS)}
                </td>
                <td className={`whitespace-nowrap px-1 py-0.5 ${KIND_COLOR[r.kind] ?? 'text-zinc-400'}`}>
                  {r.kind}
                </td>
                <td className="whitespace-nowrap px-1 py-0.5 text-zinc-400">{r.taskId ?? ''}</td>
                <td className="whitespace-nowrap px-1 py-0.5 text-zinc-400">{r.pointName ?? ''}</td>
                <td className="whitespace-nowrap px-1 py-0.5 tabular-nums text-zinc-400">
                  {r.robotId !== undefined ? `#${r.robotId + 1}` : ''}
                </td>
                <td className="px-1 py-0.5 text-zinc-300">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className="shrink-0 border-t border-zinc-800 px-2.5 py-1 text-[10px] text-zinc-500">
        {st ? (
          <>
            <span>
              时间索引 {st.records} 条 · 阶 {st.time.order} · 树高 {st.time.height} · 叶子 {st.time.leafCount}{' '}
              个 · 填充 {(st.time.avgLeafFill * 100).toFixed(1)}% · 分裂 {st.time.splits} · 合并 {st.time.merges}
            </span>
            <span className="ml-2">
              点位索引 {st.point.size} 条 · 树高 {st.point.height}
            </span>
            {st.evicted > 0 && <span className="ml-2 text-amber-400">已淘汰最旧 {st.evicted} 条</span>}
          </>
        ) : (
          <span>等待内核启动…</span>
        )}
      </footer>
    </div>
  );
}
