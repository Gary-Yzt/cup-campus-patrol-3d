'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  createPatrolScene,
  groupCatalog,
  initialSelection,
  OpsReceiver,
  selectionQuota,
  trimSelection,
  type ChainHashMap,
  type PatrolHudState,
  type PatrolScene,
  type PatrolSelectablePoint,
  type PointMeta,
} from '@/lib/patrol';
import { PointPicker } from './patrol/point-picker';
import { ConsolePanel } from './patrol/console-panel';
import { DeployPanel } from './patrol/deploy-panel';
import { RobotCards } from './patrol/robot-cards';
import { TaskQueue } from './patrol/task-queue';
import { RoutePlannerPanel } from './patrol/route-planner-panel';
import { PointLookupPanel } from './patrol/point-lookup-panel';

function fmtCount(n: number): string {
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function fmtClock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 3600)
    .toString()
    .padStart(2, '0')}:${Math.floor((t % 3600) / 60)
    .toString()
    .padStart(2, '0')}:${(t % 60).toString().padStart(2, '0')}`;
}

/**
 * 巡检统一控制台
 *
 * 左侧：目的巡检点（校区 → 建筑类别，多选）+ 操作台
 * 右侧：机器狗状态卡；右上角：画质诊断（可折叠）
 * 改选点位 → 120ms 去抖 → 场景重解并复位
 */
export function PatrolHud() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelLayerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<PatrolScene | null>(null);
  const receiverRef = useRef<OpsReceiver | null>(null);
  const selectedRef = useRef<string[]>([]);
  const pendingRef = useRef<number | null>(null);

  const [hud, setHud] = useState<PatrolHudState | null>(null);
  const [stage, setStage] = useState('正在加载三校区巡检场景…');
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<PatrolSelectablePoint[]>([]);
  const [pointIndex, setPointIndex] = useState<ChainHashMap<string, PointMeta> | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [labelsOn, setLabelsOn] = useState(true);
  const [markersOn, setMarkersOn] = useState(true);
  const [diagOpen, setDiagOpen] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let scene: PatrolScene | null = null;
    let offState: (() => void) | null = null;
    let receiver: OpsReceiver | null = null;
    let cancelled = false;
    createPatrolScene(canvas, {
      onProgress: setStage,
      labelLayer: labelLayerRef.current ?? undefined,
    })
      .then((s) => {
        if (cancelled) {
          s.dispose();
          return;
        }
        scene = s;
        sceneRef.current = s;
        // 验收/调试用：?debug=scene 时把场景挂到 window，可在控制台 seek 到任意时刻
        if (new URLSearchParams(window.location.search).get('debug') === 'scene') {
          (window as unknown as { __patrolScene?: PatrolScene }).__patrolScene = s;
        }
        const cat = s.getCatalog();
        const sel = s.getSelection();
        setCatalog(cat);
        const idx = s.getPointIndex();
        setPointIndex(idx);
        selectedRef.current = sel;
        setSelected(sel);
        offState = s.onState(setHud);

        // 跨页联动：/patrol/ops 在线时把犬交给调度内核，离线（关闭/崩溃/休眠）自动回本地模式。
        // 判定靠心跳超时，不依赖 beforeunload；bye 只是让正常关页更快生效。
        receiver = new OpsReceiver({
          onSnapshot: (snap, meta) => {
            s.applyOpsSnapshot(snap, meta);
          },
          onStateChange: (state) => {
            if (state === 'offline') s.clearOps();
          },
        });
        receiverRef.current = receiver;
        receiver.start();
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
      if (pendingRef.current !== null) window.clearTimeout(pendingRef.current);
      pendingRef.current = null;
      receiver?.dispose();
      receiver = null;
      receiverRef.current = null;
      offState?.();
      scene?.dispose();
      sceneRef.current = null;
      delete (window as unknown as { __patrolScene?: PatrolScene }).__patrolScene;
    };
  }, []);

  const applySelected = useCallback((next: string[]) => {
    selectedRef.current = next;
    setSelected(next);
    if (pendingRef.current !== null) window.clearTimeout(pendingRef.current);
    pendingRef.current = window.setTimeout(() => {
      pendingRef.current = null;
      sceneRef.current?.setSelection(next);
    }, 120);
  }, []);

  /** 把待发的选点立刻提交（启动 / 换 K 之前必须做，否则用的是旧点集） */
  const flushSelection = useCallback(() => {
    if (pendingRef.current === null) return;
    window.clearTimeout(pendingRef.current);
    pendingRef.current = null;
    sceneRef.current?.setSelection(selectedRef.current);
  }, []);

  const groups = useMemo(() => groupCatalog(catalog), [catalog]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const quota = useMemo(() => selectionQuota(hud?.k ?? 3), [hud?.k]);

  const onToggle = useCallback(
    (id: string) => {
      const target = pointIndex?.get(id);
      if (!target) return;
      const prev = selectedRef.current;
      if (prev.includes(id)) {
        applySelected(prev.filter((x) => x !== id));
        return;
      }
      const inCampus = prev.filter((x) => pointIndex?.get(x)?.campus === target.campus);
      const limit = quota[target.campus] ?? 1;
      // 一犬一点：到上限就替换本校区最早选中的那个
      const base = inCampus.length >= limit ? prev.filter((x) => x !== inCampus[0]) : prev;
      applySelected([...base, id]);
    },
    [applySelected, pointIndex, quota],
  );

  const onMany = useCallback(
    (ids: string[], on: boolean) => {
      if (ids.length === 0) return;
      const campus = pointIndex?.get(ids[0])?.campus;
      if (!campus) return;
      if (!on) {
        const drop = new Set(ids);
        applySelected(selectedRef.current.filter((x) => !drop.has(x)));
        return;
      }
      // 本校区按上限填满（取离出发点最近的几个，替换原有选择）
      const keep = selectedRef.current.filter((x) => pointIndex?.get(x)?.campus !== campus);
      const nearest = ids
        .map((id) => pointIndex?.get(id))
        .filter((p): p is PointMeta => Boolean(p))
        .sort((a, b) => a.distFromDepotM - b.distFromDepotM)
        .slice(0, quota[campus] ?? 1)
        .map((p) => p.id);
      applySelected([...keep, ...nearest]);
    },
    [applySelected, pointIndex, quota],
  );

  const onDefault = useCallback(() => {
    applySelected(initialSelection(catalog, quota));
  }, [applySelected, catalog, quota]);

  const onFill = useCallback(() => {
    const out: string[] = [];
    for (const g of groups) {
      const pts = g.classes
        .flatMap((c) => c.points)
        .sort((a, b) => a.distFromDepotM - b.distFromDepotM);
      out.push(...pts.slice(0, quota[g.campus] ?? 1).map((p) => p.id));
    }
    applySelected(out);
  }, [applySelected, groups, quota]);

  const onStart = useCallback(() => {
    flushSelection();
    sceneRef.current?.startPatrol();
  }, [flushSelection]);

  const onK = useCallback(
    (next: number) => {
      // 换 K 后配额可能变小，先按新上限裁剪再重解
      const trimmed = trimSelection(selectedRef.current, catalog, selectionQuota(next));
      if (pendingRef.current !== null) {
        window.clearTimeout(pendingRef.current);
        pendingRef.current = null;
      }
      selectedRef.current = trimmed;
      setSelected(trimmed);
      sceneRef.current?.setSelection(trimmed);
      sceneRef.current?.setK(next);
    },
    [catalog],
  );

  const onToggleLabels = useCallback(() => {
    setLabelsOn((prev) => {
      sceneRef.current?.setLabelsVisible(!prev);
      return !prev;
    });
  }, []);

  const onToggleMarkers = useCallback(() => {
    setMarkersOn((prev) => {
      sceneRef.current?.setPatrolMarkersVisible(!prev);
      return !prev;
    });
  }, []);

  return (
    <div className="relative h-dvh w-full overflow-hidden bg-[#dfe6ec]">
      <canvas ref={canvasRef} className="absolute inset-0 h-full w-full touch-none" />
      {/* 建筑名标签层（DOM 叠加，pointer-events:none 不抢交互） */}
      <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" />

      {!hud && !error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#dfe6ec]/80 text-sm text-zinc-600">
          <div className="size-8 animate-spin rounded-full border-2 border-zinc-300 border-t-sky-500" />
          {stage}
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center p-8">
          <div className="max-w-md rounded-xl bg-white p-6 shadow-lg">
            <h2 className="mb-2 text-base font-semibold text-red-600">场景加载失败</h2>
            <p className="mb-4 text-sm text-zinc-600">{error}</p>
            <Button size="sm" onClick={() => window.location.reload()}>
              重新加载
            </Button>
          </div>
        </div>
      )}

      {hud && (
        <>
          {/* 左栏：标题 + 巡检点 + 操作台 */}
          <div className="absolute bottom-3 left-3 top-3 flex w-[330px] flex-col gap-2">
            <header className="flex shrink-0 items-center gap-2 rounded-xl bg-white/92 px-3 py-2 shadow-md backdrop-blur">
              <div className="min-w-0">
                <div className="truncate text-[13px] font-semibold text-zinc-800">巡检统一控制台</div>
                <div className="truncate text-[10px] text-zinc-400">
                  三校区隔离 · 一犬一校区 · {hud.speedMps.toFixed(1)} m/s
                </div>
              </div>
              <div className="ml-auto flex shrink-0 gap-1">
                <Button size="xs" variant={labelsOn ? 'default' : 'ghost'} onClick={onToggleLabels}>
                  建筑名
                </Button>
                <Button size="xs" variant={markersOn ? 'default' : 'ghost'} onClick={onToggleMarkers}>
                  巡检点
                </Button>
              </div>
            </header>

            <div className="min-h-0 flex-1">
              {hud.opsDriven && hud.opsSnapshot ? (
                <TaskQueue snap={hud.opsSnapshot} />
              ) : (
                <PointPicker
                  groups={groups}
                  selected={selectedSet}
                  quota={quota}
                  onToggle={onToggle}
                  onMany={onMany}
                  onDefault={onDefault}
                  onAll={onFill}
                  onNone={() => applySelected([])}
                />
              )}
            </div>

            <ConsolePanel
              started={hud.started}
              playing={hud.playing}
              speed={hud.speedMultiplier}
              simTimeS={hud.simTimeS}
              makespanS={hud.makespanS}
              animationEndS={hud.animationEndS}
              k={hud.k}
              hardCount={hud.hardViolations.length}
              softCount={hud.softViolations.length}
              selectionCount={hud.selectionCount}
              speedMps={hud.speedMps}
              opsControlled={hud.opsDriven}
              onStart={onStart}
              onPause={() => (hud.opsDriven ? receiverRef.current?.pause() : sceneRef.current?.setPlaying(false))}
              onResume={() => (hud.opsDriven ? receiverRef.current?.resume() : sceneRef.current?.setPlaying(true))}
              onStop={() => (hud.opsDriven ? receiverRef.current?.stop() : sceneRef.current?.stopPatrol())}
              onSpeed={(v) => (hud.opsDriven ? receiverRef.current?.setSpeed(v) : sceneRef.current?.setSpeed(v))}
              onK={onK}
            />
          </div>

          {/* 右栏：调度台模式时投放面板在上、机器狗状态卡在下；本地模式只有状态卡 */}
          <div className="absolute bottom-3 right-3 flex max-h-[calc(100dvh-140px)] w-[320px] flex-col gap-2">
            {hud.opsDriven && hud.opsSnapshot && (
              <DeployPanel
                snap={hud.opsSnapshot}
                onDeploy={(depotId) => receiverRef.current?.deploy(depotId)}
                onRecall={(depotId) => receiverRef.current?.recall(depotId)}
              />
            )}
            <div className="min-h-0 overflow-y-auto [scrollbar-width:thin]">
              <RobotCards
                robots={hud.robots}
                started={hud.started}
                followId={hud.followRobotId}
                onFollow={(id) => sceneRef.current?.followRobot(id)}
              />
            </div>
          </div>

          {/* 右上：画质诊断（折叠） */}
          <div className="absolute right-3 top-3 flex w-[236px] flex-col items-end gap-1">
            {/* 全局路线规划：最短路 / 综合代价 A* + 模拟施工区（调度台接管时不渲染） */}
            {!hud.opsDriven && (
              <RoutePlannerPanel
                hud={hud}
                onRoutePlanner={(mode) => sceneRef.current?.setRoutePlanner(mode)}
                onRiskDemo={(on) => sceneRef.current?.setRiskDemo(on)}
              />
            )}
            {/* 点位直查：编号 → 元数据（调度台接管时也照常显示） */}
            {pointIndex && catalog.length > 0 && (
              <PointLookupPanel
                pointIndex={pointIndex}
                catalog={catalog}
                onFocus={(id) => {
                  sceneRef.current?.focusPoint(id);
                }}
              />
            )}
            {/* 校园人流：无 / 低 / 中 / 高 / 极高（默认无） */}
            <div className="w-full rounded-lg bg-white/92 px-2 py-1.5 shadow-md backdrop-blur">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold text-zinc-700">校园人流</span>
                <span className="font-mono text-[9px] text-zinc-500">
                  {hud.studentLoading
                    ? '模型加载中…'
                    : hud.studentDensity === 'none'
                      ? '无'
                      : `${hud.studentCount} / ${hud.studentTarget} 人`}
                </span>
              </div>
              <div className="mt-1 flex gap-0.5 rounded-md bg-zinc-100 p-0.5">
                {(
                  [
                    ['none', '无', '不显示学生（默认）'],
                    ['low', '低', '北 12 · 南 8 · 东 4'],
                    ['medium', '中', '北 24 · 南 16 · 东 8'],
                    ['high', '高', '北 48 · 南 32 · 东 16'],
                    ['extreme', '极高', '北 96 · 南 64 · 东 32'],
                  ] as const
                ).map(([level, label, tip]) => (
                  <button
                    key={level}
                    type="button"
                    title={tip}
                    onClick={() => sceneRef.current?.setStudentDensity(level)}
                    className={`flex-1 whitespace-nowrap rounded px-0.5 py-0.5 text-[10px] transition ${
                      hud.studentDensity === level
                        ? 'bg-white text-zinc-900 shadow-sm'
                        : 'text-zinc-500 hover:text-zinc-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {!hud.opsDriven && hud.team.conflicts > 0 && (
              <div
                className="w-full rounded-lg bg-white/92 px-2 py-1 text-[10px] leading-snug text-zinc-600 shadow-md backdrop-blur"
                title="共线冲突只动画面（横移避让）；交叉冲突按直行>左转>右转让行，停等写进时刻表"
              >
                <span className="font-semibold text-zinc-700">多机协同</span>
                {' · '}
                {hud.team.conflicts} 处冲突 →{' '}
                {hud.team.unresolved === 0 ? (
                  <span className="text-emerald-600">已消解</span>
                ) : (
                  <span className="text-rose-600">残余 {hud.team.unresolved}</span>
                )}
                {hud.team.minGapM !== null && (
                  <>
                    {' · '}最小间距{' '}
                    <span className="tabular-nums text-zinc-800">{hud.team.minGapM.toFixed(2)} m</span>
                  </>
                )}
                <div className="text-[9px] text-zinc-400">
                  让行 {hud.team.yields} 次（{hud.team.yieldS.toFixed(1)} s） · 横移 {hud.team.sidesteps} 次
                  {hud.team.offRoad > 0 ? `（${hud.team.offRoad} 次踏路肩）` : ''}
                </div>
                {hud.team.effortSidestepS > 0.05 && (
                  <div
                    className="text-[9px] text-amber-600/90"
                    title="横移不占时长，但会让犬减速偏移。按 0.45 s/m + 踏路肩 0.6 s/次 折算成等效秒数，只用于方案对比，不改真实 makespan"
                  >
                    等效 {hud.team.effortMaxS.toFixed(1)} s（+{(hud.team.effortMaxS - hud.makespanS).toFixed(1)}，横移折算{' '}
                    {hud.team.effortSidestepS.toFixed(1)} s）
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              onClick={() => setDiagOpen((v) => !v)}
              className="rounded-lg bg-zinc-900/85 px-2 py-1 font-mono text-[10px] text-zinc-200 shadow-md backdrop-blur"
              title={hud.renderer}
            >
              RENDER {hud.tier}
              {hud.tierSource === 'forced' ? ' · 强制' : ''} · {hud.fps}fps
            </button>
            {diagOpen && (
              <div className="w-full rounded-lg bg-zinc-900/85 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-zinc-100 shadow-md backdrop-blur">
                <div className="grid grid-cols-[auto_3.5rem] gap-x-2 tabular-nums">
                  <span className="text-zinc-400">draw</span>
                  <span className="text-right">{hud.render.calls}</span>
                  <span className="text-zinc-400">tris</span>
                  <span className="text-right">{fmtCount(hud.render.triangles)}</span>
                  <span className="text-zinc-400">lines</span>
                  <span className="text-right">{fmtCount(hud.render.lines)}</span>
                  <span className="text-zinc-400">tex</span>
                  <span className="text-right">{hud.render.textures}</span>
                  <span className="text-zinc-400">geo</span>
                  <span className="text-right">{hud.render.geometries}</span>
                  <span className="text-zinc-400">prog</span>
                  <span className="text-right">{hud.render.programs}</span>
                  <span className="text-zinc-400">dpr</span>
                  <span className="text-right">{hud.pixelRatio}</span>
                </div>
                <div className="mt-1 border-t border-zinc-700 pt-1 text-[9px] text-zinc-400">
                  拖拽旋转 · 滚轮缩放 · 右键平移
                  <br />
                  橙球=已选巡检点 · 灰球=未选 · 深蓝方块=出发点
                </div>
              </div>
            )}
          </div>

          {/* 调度台接管提示：避免误以为还是本地模式 */}
          {hud.opsDriven && (
            <div className="absolute left-[350px] right-[340px] top-3 mx-auto max-w-[560px]">
              <div className="rounded-xl bg-emerald-600/95 px-3 py-2 text-[11px] leading-snug text-white shadow-lg">
                <b>{hud.playing ? '调度台在线 · 跟随任务队列' : '调度台已暂停 · 保持任务队列'}</b>
                <span className="ml-1 opacity-90">
                  仿真 {fmtClock(hud.opsTimeS ?? 0)} · {hud.opsRobotCount} 台犬 · {hud.speedMultiplier.toFixed(1)}×；左下控制台可暂停、继续、结束与调速
                </span>
              </div>
            </div>
          )}

          {/* 违约提示：硬（红，禁止启动）/ 软（黄，允许启动）；调度台接管时本地解不算数 */}
          {!hud.opsDriven && (hud.hardViolations.length > 0 || hud.softViolations.length > 0) && (
            <div className="absolute left-[350px] right-[340px] top-3 mx-auto max-w-[560px]">
              {hud.hardViolations.length > 0 ? (
                <div className="rounded-xl bg-red-600/95 px-3 py-2 text-[11px] leading-snug text-white shadow-lg">
                  ⛔ {hud.hardViolations.slice(0, 2).join('；')}
                </div>
              ) : (
                <div className="rounded-xl bg-amber-500/95 px-3 py-2 text-[11px] leading-snug text-white shadow-lg">
                  <b>{hud.softViolations.length} 处软违约：</b>
                  {hud.softViolations.slice(0, 2).join('；')}
                  {hud.softViolations.length > 2 ? ' …' : ''}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
