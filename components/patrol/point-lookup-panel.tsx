'use client';

import { useState } from 'react';
import type { ChainHashMap, PatrolSelectablePoint, PointMeta } from '@/lib/patrol';

interface Props {
  pointIndex: ChainHashMap<string, PointMeta>;
  catalog: PatrolSelectablePoint[];
  onFocus: (id: string) => void;
}

const DATALIST_ID = 'patrol-point-lookup-ids';
const STATS_TITLE =
  '自实现链地址法哈希表：FNV-1a 哈希 + 桶内单向链表（拉链）+ 负载因子超过阈值自动翻倍扩容；按点位编号一步直查，不扫数组';

/**
 * 点位直查面板（只调用传入的 pointIndex 与 catalog，不做业务计算）
 *
 * 输入编号 → 哈希直查一步取档案；输入非完整编号 → 线性前缀扫描最多 6 个候选；
 * 点候选才把输入填成完整编号并走哈希直查。
 */
export function PointLookupPanel({ pointIndex, catalog, onFocus }: Props) {
  const [query, setQuery] = useState('');
  const key = query.trim().toUpperCase();
  const meta = key ? pointIndex.get(key) : undefined;
  const candidates: PatrolSelectablePoint[] = [];
  if (key && !meta) {
    for (const c of catalog) {
      if (c.id.toUpperCase().startsWith(key)) {
        candidates.push(c);
        if (candidates.length >= 6) break;
      }
    }
  }
  const st = pointIndex.stats();
  const statsLine = `哈希表 ${st.size} 点 · ${st.capacity} 桶 · 负载因子 ${st.loadFactor.toFixed(2)} · 最长链 ${st.maxChainLength} · 扩容 ${st.resizes} 次`;
  const displayName = meta
    ? meta.buildingName !== meta.name
      ? `${meta.name}（${meta.buildingName}）`
      : meta.name
    : '';

  return (
    <div className="w-full rounded-lg bg-white/92 px-2 py-1.5 shadow-md backdrop-blur">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-semibold text-zinc-700">点位直查</span>
        <span className="text-[9px] text-zinc-400" title={STATS_TITLE}>
          编号 → 档案
        </span>
      </div>
      <input
        list={DATALIST_ID}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="输入点位编号，如 G3D-B010"
        className="mt-1 w-full rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] text-zinc-800 outline-none focus:border-sky-400"
      />
      <datalist id={DATALIST_ID}>
        {catalog.map((c) => (
          <option key={c.id} value={c.id}>
            {c.id}
          </option>
        ))}
      </datalist>

      {meta && (
        <div className="mt-1 rounded-md border border-zinc-100 bg-zinc-50/70 px-1.5 py-1 text-[9px] leading-snug text-zinc-600">
          <div className="flex items-center justify-between gap-1">
            <span className="truncate text-[10px] font-semibold text-zinc-800">{displayName}</span>
            <button
              type="button"
              onClick={() => onFocus(meta.id)}
              className="shrink-0 rounded bg-emerald-500 px-1.5 py-0.5 text-[9px] font-medium text-white hover:bg-emerald-600"
            >
              定位
            </button>
          </div>
          <div className="truncate font-mono text-[8.5px] text-zinc-400">
            {meta.id} · 停靠节点 {meta.graphNode}
          </div>
          <div>
            {meta.campusName} · {meta.classLabel}
          </div>
          <div>
            坐标 ({meta.x.toFixed(1)}, {meta.z.toFixed(1)}) m
          </div>
          <div>距出发点 {meta.distFromDepotM.toFixed(1)} m</div>
          <div title="按类别事件库派生的项目配置">传感器类型：{meta.sensors.join(' · ')}</div>
          <div title="按类别事件库派生的项目配置">
            巡检频次：{meta.inspectPerDay.toFixed(2)} 次/日 · 约每{' '}
            {(24 / meta.inspectPerDay).toFixed(1)} 小时一次
          </div>
          <div className="text-[8px] text-zinc-400">传感器类型与巡检频次：按类别事件库派生的项目配置</div>
        </div>
      )}

      {!meta && key && candidates.length === 0 && (
        <div className="mt-1 text-[10px] text-rose-600">未找到该编号</div>
      )}

      {!meta && key && candidates.length > 0 && (
        <div className="mt-1 flex flex-col gap-0.5">
          {candidates.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setQuery(c.id)}
              className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[9px] text-zinc-600 hover:bg-zinc-100"
            >
              <span className="shrink-0 whitespace-nowrap font-mono text-zinc-800">{c.id}</span>
              <span className="min-w-0 flex-1 truncate">{c.name}</span>
              <span className="ml-auto shrink-0 text-zinc-400">{c.campusName}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mt-1 text-[9px] leading-snug text-zinc-500" title={STATS_TITLE}>
        {statsLine}
      </div>
    </div>
  );
}
