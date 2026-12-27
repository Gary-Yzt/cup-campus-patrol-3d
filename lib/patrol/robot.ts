/**
 * 机器狗层：GLB 装配 + 程序化步态
 *
 * GLB 事实（blender_export_glb.py 产出，14 节点全为场景根直子节点、变换 identity）：
 *   - 12 个腿/头网格全部使用材质 0「材质_1」（灰主外壳），body 用全部 14 材质；
 *   - 关节 EMPTY 已删除 → 需在运行时按 bbox 重建「髋→膝→踝」嵌套轴点；
 *   - 传感器聚在 Blender -Y 端 → export_yup 后狗头朝 +Z，前腿在 +Z 侧。
 *
 * 装配思路：把根直子节点重新挂到嵌套 Group 轴点下
 *   hipPivot(髋, rotation.x=大腿摆动) → kneePivot(膝) → anklePivot(踝)
 * 各轴点取关节网格 bbox 的 (center.x, max.y, center.z)（踝/颈取相应端）。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const asset = (p: string) => `${BASE}/${p}`;

/** 每台机器狗的染色（主外壳材质 0）；≥4 台时第 4 台用紫色，避免与 1 号撞色 */
export const ROBOT_COLORS = [0x3f7fd4, 0xe0653f, 0x53a86b, 0x8b5cf6];

export interface RobotRig {
  /** 根节点：position = (x, 0, z)，rotation.y = 朝向（狗默认朝 +Z） */
  root: THREE.Group;
  /** 推进步态相位与机身起伏；moving=false 时缓入站立位 */
  update(dt: number, speedMps: number): void;
  setTint(color: THREE.ColorRepresentation): void;
  dispose(): void;
}

interface LegChain {
  hip: THREE.Object3D;
  knee: THREE.Object3D;
  ankle: THREE.Object3D;
}

interface RigInternals {
  legs: LegChain[];
  neck: THREE.Object3D | null;
  body: THREE.Object3D | null;
  bodyBaseY: number;
  phase: number;
  blend: number;
  seed: number;
  shellMaterials: THREE.MeshStandardMaterial[];
}

const LEG_SUFFIX = ['FL', 'FR', 'RL', 'RR'] as const;

let cachedTemplate: THREE.Group | null = null;
let templateFailed = false;

/** 加载（并缓存）装配好的机器狗模板；GLB 不可用时返回 null（走程序化兜底） */
export async function loadRobotTemplate(): Promise<THREE.Group | null> {
  if (cachedTemplate) return cachedTemplate;
  if (templateFailed) return null;
  try {
    const loader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath(asset('draco/'));
    loader.setDRACOLoader(draco);
    const gltf = await loader.loadAsync(asset('models/robot-dog.glb'));
    cachedTemplate = rigRobot(gltf.scene);
    return cachedTemplate;
  } catch (err) {
    console.warn('[patrol] robot-dog.glb 加载失败，使用程序化占位模型', err);
    templateFailed = true;
    return null;
  }
}

/** 把 14 个根直子节点重建为嵌套轴点骨架（导出供测试） */
export function rigRobot(scene: THREE.Group): THREE.Group {
  const root = new THREE.Group();
  root.name = 'robot-dog-template';
  const box = new THREE.Box3();
  const topOf = (node: THREE.Object3D): THREE.Vector3 => {
    box.setFromObject(node);
    const c = box.getCenter(new THREE.Vector3());
    return new THREE.Vector3(c.x, box.max.y, c.z);
  };
  const bottomOf = (node: THREE.Object3D): THREE.Vector3 => {
    box.setFromObject(node);
    const c = box.getCenter(new THREE.Vector3());
    return new THREE.Vector3(c.x, box.min.y, c.z);
  };

  const byName = new Map<string, THREE.Object3D>();
  scene.children.forEach((ch) => byName.set(ch.name, ch));

  /**
   * 关键：GLB 14 个节点的局部变换都是 identity，几何直接用世界坐标。
   * 挂到轴点 Group 下后，父级位置会再叠加一次 → 必须把网格的 position 抵消成 -pivotWorld，
   * 否则腿会整体平移一个髋/膝坐标量（表现为腿飞离机身）。
   */
  const bindToPivot = (mesh: THREE.Object3D, pivotWorld: THREE.Vector3) => {
    mesh.position.copy(pivotWorld).multiplyScalar(-1);
  };

  // 腿：髋→膝→踝 三级嵌套
  for (const suf of LEG_SUFFIX) {
    const thigh = byName.get(`thigh_${suf}`);
    const shin = byName.get(`shin_${suf}`);
    const foot = byName.get(`foot_${suf}`);
    if (!thigh || !shin || !foot) continue;
    const hip = topOf(thigh);
    const knee = topOf(shin);
    const ankle = topOf(foot);
    const hipPivot = new THREE.Group();
    hipPivot.name = `hip_${suf}`;
    hipPivot.position.copy(hip);
    const kneePivot = new THREE.Group();
    kneePivot.name = `knee_${suf}`;
    kneePivot.position.copy(knee).sub(hip);
    const anklePivot = new THREE.Group();
    anklePivot.name = `ankle_${suf}`;
    anklePivot.position.copy(ankle).sub(knee);
    root.add(hipPivot);
    hipPivot.add(thigh);
    bindToPivot(thigh, hip);
    hipPivot.add(kneePivot);
    kneePivot.add(shin);
    bindToPivot(shin, knee);
    kneePivot.add(anklePivot);
    anklePivot.add(foot);
    bindToPivot(foot, ankle);
  }

  // 颈轴（头部环顾）
  const head = byName.get('head');
  if (head) {
    const neck = bottomOf(head);
    const neckPivot = new THREE.Group();
    neckPivot.name = 'neck';
    neckPivot.position.copy(neck);
    root.add(neckPivot);
    neckPivot.add(head);
    bindToPivot(head, neck);
  }

  // 躯干（机身起伏）
  const body = byName.get('body');
  if (body) {
    body.position.set(0, 0, 0);
    root.add(body);
  }
  // 其余未识别节点直接挂回，避免丢失
  const consumed = new Set<string>();
  for (const suf of LEG_SUFFIX) {
    consumed.add(`thigh_${suf}`);
    consumed.add(`shin_${suf}`);
    consumed.add(`foot_${suf}`);
  }
  consumed.add('head');
  consumed.add('body');
  scene.children.slice().forEach((ch) => {
    if (!consumed.has(ch.name)) root.add(ch);
  });
  return root;
}

/** 从模板克隆一台机器狗并装配步态 */
export function createRobot(template: THREE.Group | null, color: THREE.ColorRepresentation, index = 0): RobotRig {
  const root = template ? (template.clone(true) as THREE.Group) : createPlaceholder(color);
  root.name = `robot-${index}`;
  const internals = collectInternals(root);
  const shellMaterials: THREE.MeshStandardMaterial[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const out: THREE.Material[] = mats.map((m) => {
      // 只克隆主外壳（材质 0「材质_1」），其余细节材质跨犬共享
      if (m && m.name === '材质_1') {
        const c = (m as THREE.MeshStandardMaterial).clone();
        shellMaterials.push(c);
        return c;
      }
      return m;
    });
    mesh.material = out.length === 1 ? out[0] : out;
  });
  // 兜底：材质名被清掉时，腿/头单体网格的材质即主外壳
  if (shellMaterials.length === 0) {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material)) return;
      const parentName = mesh.parent?.name ?? '';
      if (parentName.startsWith('thigh') || parentName.startsWith('shin') || parentName.startsWith('foot') || parentName === 'neck') {
        const c = (mesh.material as THREE.MeshStandardMaterial).clone();
        shellMaterials.push(c);
        mesh.material = c;
      }
    });
  }
  const tint = new THREE.Color(color);
  shellMaterials.forEach((m) => m.color.copy(tint));

  const state: RigInternals = {
    legs: internals.legs,
    neck: internals.neck,
    body: internals.body,
    bodyBaseY: internals.bodyBaseY,
    phase: (index * 0.5) % 1,
    blend: 0,
    seed: index * 1.7,
    shellMaterials,
  };

  return {
    root,
    update(dt: number, speedMps: number) {
      updateGait(state, dt, speedMps);
    },
    setTint(c: THREE.ColorRepresentation) {
      const col = new THREE.Color(c);
      shellMaterials.forEach((m) => m.color.copy(col));
    },
    dispose() {
      root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          mats.forEach((m) => m?.dispose());
        }
      });
    },
  };
}

function collectInternals(root: THREE.Group): {
  legs: LegChain[];
  neck: THREE.Object3D | null;
  body: THREE.Object3D | null;
  bodyBaseY: number;
} {
  const legs: LegChain[] = [];
  for (const suf of LEG_SUFFIX) {
    const hip = root.getObjectByName(`hip_${suf}`);
    const knee = root.getObjectByName(`knee_${suf}`);
    const ankle = root.getObjectByName(`ankle_${suf}`);
    if (hip && knee && ankle) legs.push({ hip, knee, ankle });
  }
  const neck = root.getObjectByName('neck') ?? null;
  const body = root.getObjectByName('body') ?? null;
  const bodyBaseY = body ? body.position.y : 0;
  return { legs, neck, body, bodyBaseY };
}

const STRIDE_CYCLE_M = 0.9; // 一个步态周期前进的米数
const WALK = { thigh: -0.45, shin: 0.5, shinSwing: 0.3 };
const STAND = { thigh: 0.0, shin: 0.32 };

function updateGait(s: RigInternals, dt: number, speedMps: number): void {
  // blend：0=站立位，1=行走位
  const target = speedMps > 0.05 ? 1 : 0;
  s.blend += (target - s.blend) * Math.min(1, dt * 4);
  if (speedMps > 0.05) s.phase = (s.phase + (speedMps * dt) / STRIDE_CYCLE_M) % 1;

  const twoPi = Math.PI * 2;
  // 对角步态：FL/RR 同相，FR/RL 反相
  for (let i = 0; i < s.legs.length; i++) {
    const leg = s.legs[i];
    const offset = i % 2 === 0 ? 0 : 0.5;
    const sw = Math.sin(twoPi * (s.phase + offset));
    const thighT = WALK.thigh * sw;
    const shinT = WALK.shin + WALK.shinSwing * sw;
    const ankleT = -(thighT + shinT) + 0.1 * sw; // 踝补偿保持脚掌水平
    leg.hip.rotation.x += (thighT - leg.hip.rotation.x) * Math.min(1, dt * 12);
    leg.knee.rotation.x += (shinT - leg.knee.rotation.x) * Math.min(1, dt * 12);
    leg.ankle.rotation.x += (ankleT - leg.ankle.rotation.x) * Math.min(1, dt * 12);
  }
  // 站立位过渡：blend→0 时膝部保留微曲
  if (s.blend < 0.99) {
    for (const leg of s.legs) {
      leg.hip.rotation.x += (STAND.thigh * (1 - s.blend) - leg.hip.rotation.x) * Math.min(1, dt * 6);
      leg.knee.rotation.x += (STAND.shin * (1 - s.blend) - leg.knee.rotation.x) * Math.min(1, dt * 6);
      leg.ankle.rotation.x += (-STAND.shin * (1 - s.blend) - leg.ankle.rotation.x) * Math.min(1, dt * 6);
    }
  }
  // 机身起伏：对角步态每周期两次触地 → 2 倍频
  if (s.body) {
    const bob = s.blend * 0.02 * Math.sin(2 * twoPi * s.phase);
    const breath = (1 - s.blend) * 0.006 * Math.sin(twoPi * s.phase * 0.5 + s.seed);
    s.body.position.y = s.bodyBaseY + bob + breath;
    s.body.rotation.z = s.blend * 0.018 * Math.sin(2 * twoPi * s.phase + Math.PI / 2);
  }
  // 头部环顾（行走与站立都做，频率不同）
  if (s.neck) {
    const rate = s.blend > 0.5 ? 0.9 : 0.35;
    s.neck.rotation.y = 0.28 * Math.sin(twoPi * s.phase * rate + s.seed);
    s.neck.rotation.x = 0.07 * Math.sin(twoPi * s.phase * rate * 1.3 + s.seed);
  }
}

/** 程序化占位机器狗（GLB 缺失时的兜底，与真模型同尺寸、同接口） */
function createPlaceholder(color: THREE.ColorRepresentation): THREE.Group {
  const root = new THREE.Group();
  root.name = 'robot-dog-placeholder';
  const shell = new THREE.MeshLambertMaterial({ color });
  const dark = new THREE.MeshLambertMaterial({ color: 0x333a40 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.17, 0.58), shell);
  body.name = 'body';
  body.position.set(0, 0.45, 0);
  root.add(body);

  const head = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.15, 0.2), shell);
  head.name = 'head';
  head.position.set(0, 0.52, 0.33);
  const neckPivot = new THREE.Group();
  neckPivot.name = 'neck';
  neckPivot.position.set(0, 0.48, 0.22);
  root.add(neckPivot);
  neckPivot.add(head);
  head.position.set(0, 0.04, 0.11);
  const snout = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.07, 0.1), dark);
  snout.position.set(0, -0.02, 0.13);
  head.add(snout);

  for (const suf of LEG_SUFFIX) {
    const front = suf.startsWith('F');
    const side = suf.endsWith('L') ? -1 : 1;
    const hipPos = new THREE.Vector3(side * 0.12, 0.46, front ? 0.2 : -0.2);
    const kneePos = new THREE.Vector3(side * 0.13, 0.26, front ? 0.22 : -0.22);
    const anklePos = new THREE.Vector3(side * 0.13, 0.07, front ? 0.22 : -0.22);
    const hipPivot = new THREE.Group();
    hipPivot.name = `hip_${suf}`;
    hipPivot.position.copy(hipPos);
    const thigh = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.22, 0.07), shell);
    thigh.position.set(0, -0.11, 0);
    hipPivot.add(thigh);
    const kneePivot = new THREE.Group();
    kneePivot.name = `knee_${suf}`;
    kneePivot.position.copy(kneePos).sub(hipPos);
    const shin = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.2, 0.05), shell);
    shin.position.set(0, -0.1, 0);
    kneePivot.add(shin);
    const anklePivot = new THREE.Group();
    anklePivot.name = `ankle_${suf}`;
    anklePivot.position.copy(anklePos).sub(kneePos);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.09), dark);
    foot.position.set(0, -0.025, 0.02);
    anklePivot.add(foot);
    root.add(hipPivot);
    hipPivot.add(kneePivot);
    kneePivot.add(anklePivot);
  }
  return root;
}
