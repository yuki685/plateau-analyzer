import {
  Viewer,
  ImageryLayer,
  UrlTemplateImageryProvider,
  Credit,
  Cartesian3,
} from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css'; // Cesium の UI（ボタン・出典表示など）の見た目
import './style.css';

// TypeScript に「window には CESIUM_BASE_URL という文字列プロパティがある」と教える型宣言。
// これがないと window.CESIUM_BASE_URL への代入が型エラーになる。
declare global {
  interface Window {
    CESIUM_BASE_URL: string;
  }
}

/**
 * 【概要】Cesium が実行時に fetch する静的ファイル（Workers / Assets など）の置き場所を設定する。
 *         Viewer を生成するより「前」に呼ぶ必要がある。
 * 【引数】なし
 * 【戻り値】なし
 */
function configureCesiumBaseUrl(): void {
  // vite.config.ts の dest（cesiumStatic）と一致させる。
  // 先頭の "/" はサイトのルートからの住所、末尾の "/" は後ろに "Workers/..." をつなげるため。
  window.CESIUM_BASE_URL = '/cesiumStatic/';
}

/**
 * 【概要】地理院タイルを背景にした Cesium Viewer を生成する。
 *         Cesium ion（アクセストークンが必要）に依存する機能はすべて無効化する。
 * 【引数】containerId - 描画先の div 要素の id
 * 【戻り値】生成した Viewer インスタンス
 */
function createViewer(containerId: string): Viewer {
  // 地理院タイル（標準地図）の画像プロバイダ。
  // {z}/{x}/{y} はズームレベルとタイル座標。Cesium が表示範囲に応じて自動で置き換えて取得する。
  const gsiProvider = new UrlTemplateImageryProvider({
    url: 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png',
    maximumLevel: 18,
    // 出典表示は地理院タイルの利用規約上の必須事項。第2引数 true で画面上に表示する。
    credit: new Credit(
      '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">地理院タイル</a>',
      true,
    ),
  });

  return new Viewer(containerId, {
    // Provider（タイルの取得係）を Layer（地球への貼り付け係）で包んで、背景地図にする
    baseLayer: new ImageryLayer(gsiProvider),

    // --- Cesium ion に依存する UI を無効化（トークンなしで動かすため） ---
    baseLayerPicker: false, // 背景地図の切替（ion の衛星画像などを使う）
    geocoder: false,        // 地名検索（ion の検索サービスを使う）

    // --- 今回使わない UI を無効化（画面をすっきりさせ、スマホでの誤操作を防ぐ） ---
    timeline: false,             // 画面下の時間軸
    animation: false,            // 左下の時計
    sceneModePicker: false,      // 3D / 2D 切替
    navigationHelpButton: false, // 操作方法のヘルプ
  });
}

/**
 * 【概要】カメラを東京駅上空へ移動する（動作確認用の初期視点）。
 * 【引数】viewer - 対象の Viewer
 * 【戻り値】なし
 */
function setInitialView(viewer: Viewer): void {
  // fromDegrees(経度, 緯度, 高さ[m]) で、地球中心を原点とする3次元座標（Cartesian3）に変換する。
  // Cesium の内部座標はすべてこの「地球中心直交座標」。緯度経度のままでは扱えない。
  viewer.camera.setView({
    destination: Cartesian3.fromDegrees(139.767, 35.681, 20000),
  });
}

// --- エントリーポイント ---
configureCesiumBaseUrl();
const viewer = createViewer('cesiumContainer');
setInitialView(viewer);