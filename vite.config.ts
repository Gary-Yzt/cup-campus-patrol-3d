import tailwindcss from '@tailwindcss/postcss';
import vinext from 'vinext';
import { defineConfig } from 'vite';
export default defineConfig({
  plugins: [vinext()],
  css: { postcss: { plugins: [tailwindcss()] } },
  // 这三个依赖在页面跑起来之后才会被首次加载。若不预先打包，Vite 会在运行中
  // 触发一次依赖优化，而优化结束时要删临时目录，本机的安全删除垫片会拦下 bulk delete，
  // 直接把 dev server 打死（2026-11-13 学生模型接入时撞了两次）。
  optimizeDeps: {
    include: [
      'three',
      'three/addons/loaders/GLTFLoader.js',
      'three/addons/utils/SkeletonUtils.js',
    ],
  },
  server: { host: '127.0.0.1' },
});
