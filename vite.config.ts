import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

// Cesium の静的ファイルのありか (npm install で node_modules に入っている）
const cesiumSource = 'node_modules/cesium/Build/Cesium';
// 配信時のフォルダ名（ブラウザからは /cesiumStatic/... でアクセスされる）
const cesiumBaseUrl = 'cesiumStatic';

export default defineConfig({
  plugins: [
    viteStaticCopy({
      targets: [
        // Cesium が実行時に URL で直接 fetch するフォルダを、配信される場所へコピーする。
        // vite-plugin-static-copy v4 はコピー元の階層をそのまま保つため、
        // stripBase: 4 で先頭の node_modules/cesium/Build/Cesium を取り除き、
        // /cesiumStatic/Workers/... のような住所で配信されるようにする。
        { src: `${cesiumSource}/Workers`, dest: cesiumBaseUrl, rename: { stripBase: 4 } },
        { src: `${cesiumSource}/Assets`, dest: cesiumBaseUrl, rename: { stripBase: 4 } },
        { src: `${cesiumSource}/ThirdParty`, dest: cesiumBaseUrl, rename: { stripBase: 4 } },
        { src: `${cesiumSource}/Widgets`, dest: cesiumBaseUrl, rename: { stripBase: 4 } },
      ],
    }),
  ],
});