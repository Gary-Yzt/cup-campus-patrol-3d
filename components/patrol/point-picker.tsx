'use client';

import type { ReactNode } from 'react';
import type { CampusGroup, CampusKey } from '@/lib/patrol';
import { CheckRow } from './ui-bits';

interface Props {
  groups: CampusGroup[];
  selected: Set<string>;
  /** 每校区可选点数上限（= 本校区犬数） */
  quota: Record<CampusKey, number>;
  onToggle: (id: string) => void;
  onMany: (ids: string[], on: boolean) => void;
  onDefault: () => void;
  onAll: () => void;
  onNone: () => void;
}

function MiniButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded px-1 py-[1px] text-[10px] text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-800"
    >
      {children}
    </button>
  );
}

/**
 * 目的巡检点列表：校区 → 建筑类别 → 点位，可多选。
 * 默认勾选原算例的 10 个启用点；改选后由上层 debounce 触发重解。
 */
export function PointPicker({ groups, selected, quota, onToggle, onMany, onDefault, onAll, onNone }: Props) {
  const total = groups.reduce((a, g) => a + g.total, 0);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl bg-white/92 shadow-md backdrop-blur">
      <header className="flex shrink-0 items-center gap-2 border-b border-zinc-200/70 px-3 py-1.5">
        <h2 className="text-[11px] font-semibold text-zinc-600">目的巡检点</h2>
        <span className="text-[10px] tabular-nums text-zinc-400">
          {selected.size}/{total}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <MiniButton onClick={onDefault}>默认</MiniButton>
          <MiniButton onClick={onAll}>满选</MiniButton>
          <MiniButton onClick={onNone}>清空</MiniButton>
        </div>
      </header>
      <div className="shrink-0 border-b border-zinc-200/70 px-3 py-1 text-[9.5px] leading-tight text-zinc-400">
        <div>
          一犬一点：每校区上限 = 本校区犬数（北 {quota.north} / 南 {quota.south} / 东 {quota.east}）
        </div>
        <div className="text-zinc-300">开窗 = 犬接到任务的时刻（本阶段为启动瞬间 0:00）</div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1 [scrollbar-width:thin]">
        {groups.map((g) => {
          const ids = g.classes.flatMap((c) => c.points.map((p) => p.id));
          const sel = ids.filter((id) => selected.has(id)).length;
          const limit = quota[g.campus] ?? 1;
          return (
            <details key={g.campus} open className="mb-0.5">
              <summary
                className="flex cursor-pointer list-none items-center gap-1 rounded px-1.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100/80"
                title={`本校区 ${limit} 台犬，最多选 ${limit} 个点`}
              >
                <span className="text-[9px] text-zinc-400">▾</span>
                {g.campusName}
                <span className="font-normal text-zinc-400">{g.total}</span>
                <span
                  className={`ml-auto text-[10px] font-normal tabular-nums ${sel > 0 ? 'text-orange-600' : 'text-zinc-300'}`}
                >
                  {sel}/{limit}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onMany(ids, true);
                  }}
                  className="rounded px-1 text-[10px] font-normal text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
                >
                  全
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onMany(ids, false);
                  }}
                  className="rounded px-1 text-[10px] font-normal text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
                >
                  清
                </button>
              </summary>

              <div className="ml-2 border-l border-zinc-200/80 pl-1">
                {g.classes.map((c) => (
                  <div key={c.classId} className="mb-0.5">
                    <div className="flex items-center gap-1 px-1.5 pt-1 text-[10px] font-medium text-zinc-400">
                      {c.classLabel}
                      <span className="text-zinc-300">{c.points.length}</span>
                    </div>
                    {c.points.map((p) => (
                      <CheckRow
                        key={p.id}
                        checked={selected.has(p.id)}
                        onChange={() => onToggle(p.id)}
                        label={p.name}
                        title={`${p.buildingName} · 距出发点 ${Math.round(p.distFromDepotM)} m · 开窗 ${p.releaseS} s · 截止 ${p.twLateS} s${
                          p.hasWindow ? '' : '（无原始时间窗，默认 0–1500 s）'
                        }`}
                        hint={
                          <span className="flex shrink-0 items-center gap-1">
                            <span
                              className={`text-[9px] tabular-nums ${p.hasWindow ? 'text-zinc-400' : 'text-zinc-300'}`}
                            >
                              {p.hasWindow ? `${p.twEarlyS}–${p.twLateS}` : '无窗'}
                            </span>
                            <span className="w-8 text-right text-[9px] tabular-nums text-zinc-300">
                              {Math.round(p.distFromDepotM)}m
                            </span>
                          </span>
                        }
                      />
                    ))}
                  </div>
                ))}
              </div>
            </details>
          );
        })}
      </div>
    </section>
  );
}
