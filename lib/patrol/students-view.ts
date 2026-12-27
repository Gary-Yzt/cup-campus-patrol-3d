/**
 * 学生渲染层（three.js）
 *
 * 每个学生一个模型实例（克隆骨架），行走/奔跑播原地循环动作，
 * 站立不播动作（模型绑定姿势本身就是自然站姿）。
 *
 * 性能取舍：
 * - 6 个模型各只加载一次，几何与材质全场共用，克隆只复制骨架
 * - 每个学生 1~2 个网格（离线已把 47~63 个网格合并），96 人约 100 次绘制；
 *   极高档 192 人约 2 倍绘制
 * - 站立学生不建 AnimationMixer，省掉四分之一的开销
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';
import {
  advanceStudents,
  createStudentStates,
  type DogPoint,
  type StudentMode,
  type StudentModelId,
  type StudentSpec,
  type StudentState,
  type StudentWalkNetwork,
} from './students';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

const MODEL_FILES: Record<StudentModelId, string> = {
  'girl-blonde': 'girl-blonde.glb',
  'girl-beret': 'girl-beret.glb',
  'boy-plain': 'boy-plain.glb',
  'boy-backpack': 'boy-backpack.glb',
  'girl-sport': 'girl-sport.glb',
  'boy-sport': 'boy-sport.glb',
};

/** 一个动作周期前进多少米——用来把「行走速度」换算成「动作播放倍速」 */
const CYCLE_M = { walk: 1.45, run: 2.6 } as const;

/** 步态播放倍速上下限（避免速度微小抖动导致 timeScale 跳变） */
const TIME_SCALE_MIN = 0.25;
const TIME_SCALE_MAX = 3.0;
/** 实际位移速度低于该值（m/s）视为停住：步态停播（timeScale=0） */
const STOP_SPEED_MPS = 0.05;

function gaitTimeScale(clipDuration: number, speedMps: number, mode: StudentMode): number {
  if (!(clipDuration > 0) || !(speedMps > 0)) return 0;
  const cycle = CYCLE_M[mode === 'run' ? 'run' : 'walk'];
  const raw = (clipDuration * speedMps) / cycle;
  return Math.max(TIME_SCALE_MIN, Math.min(TIME_SCALE_MAX, raw));
}

export interface StudentTemplate {
  id: StudentModelId;
  scene: THREE.Group;
  clip: THREE.AnimationClip | null;
}

export type StudentTemplates = Map<StudentModelId, StudentTemplate>;

/** 并行加载 6 个模型；单个失败不影响其它 */
export async function loadStudentTemplates(): Promise<StudentTemplates> {
  const loader = new GLTFLoader();
  const ids = Object.keys(MODEL_FILES) as StudentModelId[];
  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        const gltf = await loader.loadAsync(`${BASE}/models/students/${MODEL_FILES[id]}`);
        const clip = gltf.animations.length > 0 ? gltf.animations[0] : null;
        gltf.scene.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh) {
            mesh.castShadow = false;
            mesh.receiveShadow = false;
            // 模型 1.7 m 高、站在原点，包围球按几何算即可；显式算一次避免骨骼动画后不刷新
            mesh.geometry.computeBoundingSphere();
          }
        });
        return { id, scene: gltf.scene, clip } as StudentTemplate;
      } catch {
        return null;
      }
    }),
  );
  const map: StudentTemplates = new Map();
  for (const r of results) if (r) map.set(r.id, r);
  return map;
}

interface Item {
  state: StudentState;
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  /** 动作片段时长（s），用于按每帧实际位移速度换算 timeScale */
  clipDuration: number;
  /** 上一帧逻辑位置（用于按逻辑层实际位移算速度，不受动画改写根节点影响） */
  lastCx: number;
  lastCz: number;
}

export class StudentLayer {
  readonly group = new THREE.Group();
  private items: Item[] = [];
  private states: StudentState[] = [];
  private templates: StudentTemplates;
  private walkNetwork?: StudentWalkNetwork;

  constructor(templates: StudentTemplates, walkNetwork?: StudentWalkNetwork) {
    this.templates = templates;
    this.walkNetwork = walkNetwork;
    this.group.name = 'students';
  }

  get count(): number {
    return this.items.length;
  }

  /** 换一批学生（换密度时整体重建；克隆比逐个改便宜） */
  setPlan(specs: StudentSpec[], walkNetwork?: StudentWalkNetwork): void {
    if (walkNetwork) this.walkNetwork = walkNetwork;
    this.clearItems();
    this.states = createStudentStates(specs, this.walkNetwork);
    for (const st of this.states) {
      const tpl = this.templates.get(st.model);
      if (!tpl) continue;
      const root = cloneSkeleton(tpl.scene);
      root.position.set(st.cx, 0, st.cz);
      root.rotation.y = st.cyaw;
      let mixer: THREE.AnimationMixer | null = null;
      let clipDuration = 0;
      if (st.mode !== 'stand' && tpl.clip) {
        mixer = new THREE.AnimationMixer(root);
        const action = mixer.clipAction(tpl.clip);
        action.play();
        action.time = st.phase * tpl.clip.duration;
        clipDuration = tpl.clip.duration;
        mixer.timeScale = gaitTimeScale(clipDuration, st.speed, st.mode);
      }
      this.group.add(root);
      this.items.push({ state: st, root, mixer, clipDuration, lastCx: st.cx, lastCz: st.cz });
    }
  }

  /** 推进一帧；dogs 是当前所有机器狗的位置，用于侧身避让 */
  update(dt: number, dogs: DogPoint[]): void {
    if (this.items.length === 0) return;
    advanceStudents(this.states, dt, dogs, this.walkNetwork);
    for (const item of this.items) {
      const st = item.state;
      const moved = Math.hypot(st.cx - item.lastCx, st.cz - item.lastCz);
      item.lastCx = st.cx;
      item.lastCz = st.cz;
      item.root.position.set(st.cx, 0, st.cz);
      item.root.rotation.y = st.cyaw;
      if (item.mixer) {
        const actualSpeed = dt > 0 ? moved / dt : 0;
        item.mixer.timeScale =
          actualSpeed < STOP_SPEED_MPS
            ? 0
            : gaitTimeScale(item.clipDuration, actualSpeed, st.mode);
        item.mixer.update(dt);
      }
    }
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  /** 只清实例，保留模板（换密度时用） */
  private clearItems(): void {
    for (const item of this.items) {
      item.mixer?.uncacheRoot(item.root);
      item.mixer?.stopAllAction();
      this.group.remove(item.root);
    }
    this.items = [];
    this.states = [];
  }

  dispose(): void {
    this.clearItems();
    // 几何与材质由模板共用，这里不动；模板由调用方统一释放
  }
}
