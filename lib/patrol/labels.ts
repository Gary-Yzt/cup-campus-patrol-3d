/**
 * 建筑名标签层：DOM 叠加（0 纹理、0 draw call，中文清晰）
 *
 * 流程：world(x, height+3, z) → NDC → 容器像素坐标 → 绝对定位 div；
 * 剔除：相机背后 / 视口外 / 与已占位标签重叠 > 55%（按"高+大"优先占位）。
 *
 * 复刻自 lib/campus/scene.ts 的 DOM 标签范式，但只做投影与重叠剔除，
 * 不参与 hover（避免与巡检点 raycast 抢事件）。
 */
import * as THREE from 'three';
import type { Building3d, CampusKey } from './types';

const CAMPUS_SHORT: Record<CampusKey, string> = {
  north: '北',
  south: '南',
  east: '东',
};

interface LabelItem {
  el: HTMLDivElement;
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
  priority: number;
  visible: boolean;
}

export interface BuildingLabelLayer {
  /** 相机变化后调用（建议 ≤ 10 Hz，自行节流由调用方控制） */
  update(camera: THREE.PerspectiveCamera, viewWidth: number, viewHeight: number): void;
  setVisible(visible: boolean): void;
  isVisible(): boolean;
  dispose(): void;
}

/** 估算标签像素尺寸（11px 字号；汉字按 11px、ASCII 按 6px 计） */
function estimateSize(text: string): { width: number; height: number } {
  let w = 0;
  for (const ch of text) w += ch.codePointAt(0)! > 0x2e80 ? 11 : 6;
  return { width: Math.ceil(w) + 16, height: 20 };
}

/** 额外标签（场地/水体等非建筑要素，如「红旗操场」官网不标但很重要） */
export interface ExtraLabel {
  text: string;
  x: number;
  z: number;
  /** 锚点高度，默认贴地 2 m */
  y?: number;
  /** 优先级，默认 120（大于多数低矮附属房） */
  priority?: number;
}

/** 同名建筑加校区前缀消歧（体育馆 ×3、校医院 ×2）；同校区仍重名再加序号 */
function uniqueNames(buildings: Building3d[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const b of buildings) {
    const n = b.name.trim();
    if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  // 第一轮：跨校区重名加前缀
  const base = new Map<string, string>();
  for (const b of buildings) {
    const n = b.name.trim();
    if (!n) continue;
    base.set(b.id, (counts.get(n) ?? 0) > 1 ? `${CAMPUS_SHORT[b.campus]}·${n}` : n);
  }
  // 第二轮：加前缀后同校区仍同名（如两栋体育馆）补序号
  const baseCounts = new Map<string, number>();
  for (const v of base.values()) baseCounts.set(v, (baseCounts.get(v) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  for (const [id, v] of base) {
    if ((baseCounts.get(v) ?? 0) > 1) {
      const k = (seen.get(v) ?? 0) + 1;
      seen.set(v, k);
      out.set(id, `${v} ${k}`);
    } else {
      out.set(id, v);
    }
  }
  return out;
}

export function createBuildingLabelLayer(
  container: HTMLDivElement,
  buildings: Building3d[],
  extras: ExtraLabel[] = [],
): BuildingLabelLayer {
  const names = uniqueNames(buildings);
  const items: LabelItem[] = [];
  let layerVisible = true;

  const makeEl = (text: string): HTMLDivElement => {
    const el = document.createElement('div');
    el.className = 'patrol-building-label';
    el.textContent = text;
    // 内联样式：透明底 + 黑字 + 白色描边光晕（不靠白底也清晰，不晃眼）
    el.style.cssText = [
      'position:absolute',
      'left:0',
      'top:0',
      'padding:0 2px',
      'font:500 11px/15px "PingFang SC","Microsoft YaHei",sans-serif',
      'color:#111827',
      'text-shadow:0 0 3px rgba(255,255,255,0.95),0 0 2px rgba(255,255,255,0.95),0 1px 1px rgba(255,255,255,0.85)',
      'white-space:nowrap',
      'pointer-events:none',
      'user-select:none',
      'transform:translate(-50%,-100%)',
      'will-change:transform',
      'display:none',
    ].join(';');
    container.appendChild(el);
    return el;
  };

  for (const b of buildings) {
    const text = names.get(b.id);
    if (!text) continue; // 26 栋无名建筑不标（见 mapping.md）
    const el = makeEl(text);
    const size = estimateSize(text);
    items.push({
      el,
      x: b.centroid[0],
      y: b.area_m2 > 1 ? b.height + 3 : 2,
      z: b.centroid[1],
      width: size.width,
      height: size.height,
      // 高且大的建筑优先占位
      priority: b.height * 2 + Math.sqrt(Math.max(b.area_m2, 1)),
      visible: false,
    });
  }

  // 额外场地标签（红旗操场等）
  for (const e of extras) {
    const el = makeEl(e.text);
    const size = estimateSize(e.text);
    items.push({
      el,
      x: e.x,
      y: e.y ?? 2,
      z: e.z,
      width: size.width,
      height: size.height,
      priority: e.priority ?? 120,
      visible: false,
    });
  }

  const probe = new THREE.Vector3();
  const rects: { x0: number; y0: number; x1: number; y1: number }[] = [];

  function overlaps(x0: number, y0: number, x1: number, y1: number): boolean {
    for (const r of rects) {
      const ix = Math.min(x1, r.x1) - Math.max(x0, r.x0);
      const iy = Math.min(y1, r.y1) - Math.max(y0, r.y0);
      if (ix <= 0 || iy <= 0) continue;
      const inter = ix * iy;
      const area = Math.min((x1 - x0) * (y1 - y0), (r.x1 - r.x0) * (r.y1 - r.y0));
      if (area > 0 && inter / area > 0.55) return true;
    }
    return false;
  }

  function hideAll() {
    for (const it of items) {
      if (it.visible) {
        it.el.style.display = 'none';
        it.visible = false;
      }
    }
  }

  return {
    update(camera, viewWidth, viewHeight) {
      if (!layerVisible) return;
      rects.length = 0;
      const ordered = [...items].sort((a, b) => b.priority - a.priority);
      for (const it of ordered) {
        probe.set(it.x, it.y, it.z);
        const dist = camera.position.distanceTo(probe);
        probe.project(camera);
        // 背后 / 视口外 / 过远
        if (probe.z > 1 || probe.x < -1.05 || probe.x > 1.05 || probe.y < -1.05 || probe.y > 1.05 || dist > 5200) {
          if (it.visible) {
            it.el.style.display = 'none';
            it.visible = false;
          }
          continue;
        }
        const px = (probe.x * 0.5 + 0.5) * viewWidth;
        const py = (-probe.y * 0.5 + 0.5) * viewHeight;
        const x0 = px - it.width / 2;
        const y0 = py - it.height;
        if (overlaps(x0, y0, px + it.width / 2, py)) {
          if (it.visible) {
            it.el.style.display = 'none';
            it.visible = false;
          }
          continue;
        }
        rects.push({ x0, y0, x1: px + it.width / 2, y1: py });
        it.el.style.transform = `translate(-50%,-100%) translate(${px.toFixed(1)}px,${py.toFixed(1)}px)`;
        if (!it.visible) {
          it.el.style.display = 'block';
          it.visible = true;
        }
      }
    },
    setVisible(visible) {
      layerVisible = visible;
      if (!visible) hideAll();
    },
    isVisible() {
      return layerVisible;
    },
    dispose() {
      for (const it of items) it.el.remove();
      items.length = 0;
    },
  };
}
