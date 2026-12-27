'use client';

import type { PatrolHudState, RouteCompareSummary, RoutePlannerMode } from '@/lib/patrol';

interface Props {
  hud: PatrolHudState;
  onRoutePlanner: (mode: RoutePlannerMode) => void;
  onRiskDemo: (on: boolean) => void;
}

function fmtM(v: number): string {
  return `${v.toFixed(1)} m`;
}

function fmtCost(v: number): string {
  return v.toFixed(1);
}

function fmtTurns(s: RouteCompareSummary): string {
  return `${s.turns.left}·${s.turns.right}·${s.turns.uTurn}`;
}

function fmtMakespan(s: RouteCompareSummary): string {
  return s.makespanS > 0 ? `${s.makespanS.toFixed(1)} s` : '—';
}

/**
 * 全局路线规划面板（只读 hud.routeCompare，业务计算全在场景层）
 *
 * 两个分段按钮切主路线：最短路 Dijkstra（默认）/ 综合代价 A*；
 * 开关「模拟施工区」演示确定性选边与软避让。调度台接管时不渲染。
 */
export function RoutePlannerPanel({ hud, onRoutePlanner, onRiskDemo }: Props) {
  if (hud.opsDriven) return null;
  const cmp = hud.routeCompare;
  const rows: Array<{ label: string; base: string; astar: string; title?: string }> = [
    { label: '全程里程(含返程)', base: fmtM(cmp.dijkstra.distanceM), astar: fmtM(cmp.astar.distanceM) },
    { label: '综合代价', base: fmtCost(cmp.dijkstra.cost), astar: fmtCost(cmp.astar.cost), title: '等效米' },
    { label: '转弯 左·右·掉头', base: fmtTurns(cmp.dijkstra), astar: fmtTurns(cmp.astar) },
    { label: '机动车道', base: fmtM(cmp.dijkstra.serviceM), astar: fmtM(cmp.astar.serviceM) },
    { label: '小径', base: fmtM(cmp.dijkstra.pathM), astar: fmtM(cmp.astar.pathM) },
    { label: '穿越施工区', base: String(cmp.dijkstra.riskPassed), astar: String(cmp.astar.riskPassed) },
    { label: '巡检完成', base: fmtMakespan(cmp.dijkstra), astar: fmtMakespan(cmp.astar), title: 'makespan' },
  ];

  return (
    <div className="w-full rounded-lg bg-white/92 px-2 py-1.5 shadow-md backdrop-blur">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-semibold text-zinc-700">全局路线规划</span>
        <label className="flex cursor-pointer items-center gap-1 text-[9px] text-zinc-500" title="演示：在当前选点每只犬去程上，挑离腿中点最近且绕得开的位置，确定性布设一处模拟施工区">
          <input
            type="checkbox"
            checked={hud.riskDemo}
            onChange={(e) => onRiskDemo(e.target.checked)}
            className="size-2.5 cursor-pointer accent-orange-500"
          />
          模拟施工区
          {cmp.riskZoneCount > 0 && <span className="text-orange-600">({cmp.riskZoneCount})</span>}
        </label>
      </div>
      <div className="mt-1 flex gap-0.5 rounded-md bg-zinc-100 p-0.5">
        {(
          [
            ['dijkstra', '最短路', '默认：生产最短路 Dijkstra（里程最短）'],
            ['astar', '综合代价 A*', '按综合代价（路长×系数 + 转弯 + 风险）定主路线'],
          ] as const
        ).map(([mode, label, tip]) => (
          <button
            key={mode}
            type="button"
            title={tip}
            onClick={() => onRoutePlanner(mode)}
            className={`flex-1 whitespace-nowrap rounded px-0.5 py-0.5 text-[10px] transition ${
              hud.routePlanner === mode
                ? 'bg-white text-zinc-900 shadow-sm'
                : 'text-zinc-500 hover:text-zinc-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <table className="mt-1 w-full table-fixed border-collapse text-[9px] leading-tight tabular-nums">
        <thead>
          <tr className="text-zinc-400">
            <th className="w-[42%] py-[1px] text-left font-normal">对比</th>
            <th className="w-[29%] py-[1px] text-right font-normal">最短路</th>
            <th className="w-[29%] py-[1px] text-right font-normal">A*</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="border-t border-zinc-100" title={r.title}>
              <td className="truncate py-[1.5px] pr-1 text-zinc-500">{r.label}</td>
              <td className="py-[1.5px] text-right text-zinc-700">{r.base}</td>
              <td className="py-[1.5px] text-right font-medium text-zinc-800">{r.astar}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1 text-[8.5px] leading-snug text-zinc-400">
        步行道 1.0 · 机动车道 1.5 · 小径 1.25；转弯右 6 左 9；施工区 +600、人员聚集 +30（等效米）
      </div>
    </div>
  );
}
