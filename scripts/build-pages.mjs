// 构建 GitHub Pages 静态站点：带仓库子路径的静态资源前缀，输出到 out/
import { access, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const repository = process.env.GITHUB_REPOSITORY?.split('/').at(-1) ?? 'cup-campus-patrol-3d';
const basePath = (
  process.env.PAGES_BASE_PATH ??
  (repository.endsWith('.github.io') ? '' : `/${repository}`)
).replace(/\/$/, '');
if (
  !/^(\/[A-Za-z0-9._-]+)*$/.test(basePath) ||
  basePath.split('/').some((p) => p === '.' || p === '..')
) {
  throw new Error('无效的 Pages 子路径');
}

const result = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules/vinext/dist/cli.js'), 'build'],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NEXT_PUBLIC_BASE_PATH: basePath },
  },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 0);

const client = path.join(root, 'dist/client');
const out = path.join(root, 'out');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(client, out, { recursive: true });
if (basePath) {
  // vinext 也会把路由文件放在 basePath 子目录下，Pages 自带前缀，这里挪平
  await cp(path.join(client, basePath.slice(1)), out, { recursive: true });
  await rm(path.join(out, basePath.slice(1)), { recursive: true, force: true });
}

for (const rel of ['index.html', 'patrol/index.html', 'patrol/ops/index.html']) {
  await access(path.join(out, rel));
}
for (const rel of [
  'data/campuses/graph.json',
  'data/campuses/textures/asphalt.png',
  'models/robot-dog.glb',
  'models/students/girl-blonde.glb',
  'draco/draco_decoder.wasm',
]) {
  await access(path.join(out, rel));
}

const html = await readFile(path.join(out, 'index.html'), 'utf8');
if (!html.includes(`${basePath}/`) && basePath) {
  throw new Error('根页面缺少仓库子路径前缀');
}
await rm(path.join(out, '.vite'), { recursive: true, force: true });
await writeFile(path.join(out, '.nojekyll'), '');
console.log(`GitHub Pages 静态包：${out}；资源前缀：${basePath || '/'}`);
