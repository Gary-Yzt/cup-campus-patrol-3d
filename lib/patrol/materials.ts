/**
 * 建筑材质表 + 立面贴图（由 scripts/cup-material/build_south_materials.py 生成）
 *
 * 数据：public/data/campuses/building_materials.json
 * 贴图：public/data/campuses/textures/facade_sNN.png（每栋一张，256×256 可平铺）
 *
 * 每栋独立贴图 + RepeatWrapping：UV 直接用米制（u=沿墙长/4m，v=高/4m），
 * 天然平铺，不会出现"图集内 fract 塌成常数"的退化 UV。
 */
import * as THREE from 'three';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

/** 材质来源：截图取色 / 同类推断 / 手动指定 / 兜底分配 */
export type MaterialSource = 'screenshot' | 'inferred' | 'manual' | 'assigned';

export interface BuildingMaterialEntry {
  name: string;
  roofColor: string;
  wallColor: string;
  facadeTex: string;
  source: MaterialSource;
}

interface RawMaterials {
  meta: { tile: number; textureMeters: number };
  buildings: Record<string, BuildingMaterialEntry>;
}

export interface BuildingMaterials {
  textureMeters: number;
  entry(id: string): BuildingMaterialEntry | undefined;
  /** 白模墙面材质（无材质条目的建筑用） */
  whiteWall: THREE.MeshLambertMaterial;
  /** 屋顶材质（顶点色） */
  roof: THREE.MeshLambertMaterial;
  /** 按桶 key 取墙面材质（带贴图、RepeatWrapping）；"__white" 为白模 */
  wallMaterialByKey(key: string): THREE.MeshLambertMaterial;
  /** 墙面材质的分桶 key（用于几何合并） */
  wallKey(id: string): string;
  dispose(): void;
}

export async function loadBuildingMaterials(): Promise<BuildingMaterials | null> {
  try {
    const res = await fetch(`${BASE}/data/campuses/building_materials.json`);
    if (!res.ok) return null;
    const raw = (await res.json()) as RawMaterials;
    const loader = new THREE.TextureLoader();

    const paths = [...new Set(Object.values(raw.buildings).map((e) => e.facadeTex))];
    const loaded = await Promise.all(
      paths.map(async (p) => {
        const tex = await loader.loadAsync(`${BASE}/data/campuses/${p}`);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = 4;
        tex.needsUpdate = true;
        return [p, tex] as const;
      }),
    );
    const textures = new Map(loaded);

    const wallMats = new Map<string, THREE.MeshLambertMaterial>();
    const whiteWall = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const roof = new THREE.MeshLambertMaterial({ vertexColors: true });

    return {
      textureMeters: raw.meta.textureMeters || 4,
      entry: (id) => raw.buildings[id],
      whiteWall,
      roof,
      wallKey: (id) => raw.buildings[id]?.facadeTex ?? '__white',
      wallMaterialByKey(key) {
        if (key === '__white') return whiteWall;
        const cached = wallMats.get(key);
        if (cached) return cached;
        const tex = textures.get(key);
        if (!tex) return whiteWall;
        const mat = new THREE.MeshLambertMaterial({ map: tex });
        wallMats.set(key, mat);
        return mat;
      },
      dispose() {
        textures.forEach((t) => t.dispose());
        wallMats.forEach((m) => m.dispose());
        whiteWall.dispose();
        roof.dispose();
      },
    };
  } catch {
    return null;
  }
}
