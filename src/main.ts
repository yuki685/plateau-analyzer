import {
  Viewer,
  ImageryLayer,
  UrlTemplateImageryProvider,
  Credit,
  Cartesian3,
  Cartographic,             // 追加：地球中心座標 ⇔ 緯度・経度・高さ の変換
  Cesium3DTileset,
  Cesium3DTileStyle,        // 追加：3D Tiles の見た目を「式」で指定する仕組み
  Cesium3DTileFeature,      // 追加：3D Tiles の中の「建物1棟」を表すオブジェクト
  HeadingPitchRange,        // 追加：カメラの向き（方位・俯角）と距離をまとめて指定する
  CesiumTerrainProvider, // 追加：quantized-mesh 形式の地形を読む係
  ScreenSpaceEventHandler,  // 追加：画面上のクリックなどの操作を受け取る係
  ScreenSpaceEventType,     // 追加：操作の種類（左クリックなど）
  Math as CesiumMath, // JS 標準の Math と名前がぶつかるので別名で読み込む
} from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css'; // Cesium の UI（ボタン・出典表示など）の見た目
import './style.css';
// wasm-pack が生成した「糊コード」を読み込む。
// - default export（initWasm）：.wasm ファイルを fetch してインスタンス化する初期化関数
// - flood_depth：Rust の関数。initWasm が完了するまでは呼び出せない
// ※ wasm/pkg/ は Git 管理外なので、新しい環境では先に wasm-pack build を実行しておく必要がある
import initWasm, { flood_depth } from '../wasm/pkg/plateau_analyzer.js';
import { runFloodDepthBenchmark, demonstrateDetachedView } from './benchmark.ts';
import { BuildingRegistry } from './buildingRegistry.ts';
import { FloodAnalyzer } from './floodAnalyzer.ts';
import { FloodColorizer, applyBuildingShader } from './floodColorizer.ts';
import { WaterSurface } from './waterSurface.ts';
import { BuildingCard } from './buildingCard.ts';
import { enhanceSelect } from './customSelect.ts';
import { fetchBuildingAreas, type BuildingArea } from './plateauCatalog.ts';
import { AutoAreaLoader } from './autoAreaLoader.ts';
import { searchAreas } from './areaSearch.ts';

// TypeScript に「window には CESIUM_BASE_URL という文字列プロパティがある」と教える型宣言。
// これがないと window.CESIUM_BASE_URL への代入が型エラーになる。
declare global {
  interface Window {
    CESIUM_BASE_URL: string;
  }
}


// PLATEAU-Terrain（日本全国の地形。quantized-mesh 形式・楕円体高・Cesium ion のトークン不要）。
// 公式ドキュメント: https://docs.plateauview.mlit.go.jp/datasets/terrain/
// 出典表示「PLATEAU | Mapterhorn | 国土地理院」は layer.json に含まれ、Cesium が自動で表示する。
// 試験運用サービスのため、提供期間は保証されていない。
const PLATEAU_TERRAIN_URL = 'https://tile.plateauview.mlit.go.jp/terrain';

// 東京駅周辺のジオイド高（楕円体からジオイドまでの高さ, m）。
// 本来は地点ごとに異なる値だが、動作確認用に千代田区付近の近似値を固定で使う。
// 正確な値は国土地理院のジオイドモデルから地点ごとに求める必要がある（今後の課題）。
const APPROX_GEOID_HEIGHT_TOKYO_M = 36.7;

// 想定水位（標高, m）。ハザードマップなどの水位は「標高（平均海面からの高さ）」で表される。
const WATER_LEVEL_ORTHOMETRIC_M = 5.0;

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
    infoBox: false,              // 標準の属性表示（長くて見切れるため、代わりに buildingCard.ts のカードを使う）
    selectionIndicator: false,   // 選んだ物体の緑の枠（建物の強調は、カードの輪郭表示で行う）
  });
}

/**
 * 【概要】PLATEAU-Terrain（楕円体基準の日本の地形）を読み込み、Viewer の地形として設定する。
 *         建物データと同じ「楕円体高」の基準になるため、建物が地面に正しく接地する。
 * 【引数】viewer - 地形を設定する Viewer
 * 【戻り値】Promise<void>
 */
async function applyPlateauTerrain(viewer: Viewer): Promise<void> {
  // fromUrl はまず layer.json（地形タイルの目次）を取得し、ズーム範囲や出典情報を読み取る。
  // 以降は 3D Tiles と同じく、カメラに映る範囲・必要な細かさのタイルだけを自動で取得する。
  viewer.terrainProvider = await CesiumTerrainProvider.fromUrl(PLATEAU_TERRAIN_URL, {
    // 各頂点の「面の向き（法線）」も受け取る。光の当たり方で起伏の陰影がつき、地形が立体的に見える。
    requestVertexNormals: true,
  });

  // 地形の陰に隠れるはずのもの（坂の向こうの建物など）を、正しく隠して描画する。
  viewer.scene.globe.depthTestAgainstTerrain = true;
}

/**
 * 【概要】建物（3D Tiles）の読み込み方法を切り替えられるようにする。
 *         - 自動（チェックボックスがオン）：カメラの位置に合わせて、周辺の地域を自動で読み込む（AutoAreaLoader）
 *         - 地域の検索：あいまい検索で選んだ地域だけを読み込み、カメラを移動する（自動はオフになる）
 *         切り替えるときは、もう一方の方法で読み込んだタイルセットを片付ける。
 * 【引数】viewer   - 対象の Viewer
 *         registry - 読み込み済み建物の一覧（タイルセットの追加・削除をここに知らせる）
 *         areas    - 検索の対象にする地域の一覧
 * 【戻り値】なし
 */
function setupAreaSelector(viewer: Viewer, registry: BuildingRegistry, areas: BuildingArea[]): void {
  const autoRadio = document.querySelector<HTMLInputElement>('#areaModeAuto');
  const manualRadio = document.querySelector<HTMLInputElement>('#areaModeManual');
  const searchBox = document.querySelector<HTMLElement>('#areaSearchBox');
  const searchInput = document.querySelector<HTMLInputElement>('#areaSearch');
  const suggestionList = document.querySelector<HTMLUListElement>('#areaSuggestions');
  const areaStatus = document.querySelector<HTMLElement>('#areaStatus');
  if (!autoRadio || !manualRadio || !searchBox || !searchInput || !suggestionList || !areaStatus) {
    console.error('地域の選択欄が見つかりません。index.html を確認してください。');
    return;
  }

  const autoLoader = new AutoAreaLoader(viewer, registry, areas, (message) => {
    areaStatus.textContent = message;
  });

  // 手動で選んだ地域のタイルセット（自動のときは null）
  let manualTileset: Cesium3DTileset | null = null;

  /**
   * 【概要】手動で選んだ地域のタイルセットを片付ける。
   * 【戻り値】なし
   */
  const unloadManual = (): void => {
    if (!manualTileset) return;
    // 先に一覧から外し、その後でシーンから取り除く（取り除くと破棄されるため）
    registry.removeTileset(manualTileset);
    viewer.scene.primitives.remove(manualTileset);
    manualTileset = null;
  };

  /**
   * 【概要】指定した地域の建物を読み込み、手動で選んでいた前の地域と入れ替える。
   * 【引数】area  - 読み込む地域
   *         flyTo - 読み込み後にカメラをその地域へ移動するかどうか
   * 【戻り値】Promise<void>
   */
  const loadManual = async (area: BuildingArea, flyTo: boolean): Promise<void> => {
    searchInput.disabled = true; // 読み込みが終わるまで、別の地域を選べないようにする
    areaStatus.textContent = `読み込み中：${area.label}`;
    try {
      const tileset = await Cesium3DTileset.fromUrl(area.url);

      // 読み込みを待っている間に「自動取得」に戻された場合は、シーンに追加せずに破棄する
      if (autoRadio.checked) {
        tileset.destroy();
        return;
      }

      unloadManual();
      registry.addTileset(tileset); // ★ primitives.add より「前」に監視を始める
      viewer.scene.primitives.add(tileset);
      manualTileset = tileset;
      areaStatus.textContent = `読み込み済み：${area.label}（${area.prefecture}）`;

      if (flyTo) {
        // 広い地域ではカメラが遠すぎて建物が点になるため、建物が立体に見える距離（4km）を上限にする
        const MAX_FLY_RANGE_M = 4000;
        const range = Math.min(tileset.boundingSphere.radius * 2, MAX_FLY_RANGE_M);
        await viewer.flyTo(tileset, {
          offset: new HeadingPitchRange(0, CesiumMath.toRadians(-35), range),
        });
      }
    } catch (error) {
      console.error(`${area.label} の建物の読み込みに失敗しました:`, error);
      areaStatus.textContent = `読み込みに失敗しました：${area.label}`;
    } finally {
      searchInput.disabled = false;
    }
  };

  // ---- 検索候補の一覧 ----
  let candidates: BuildingArea[] = [];
  let activeIndex = -1; // キーボードで選んでいる候補の番号（-1 は未選択）

  /**
   * 【概要】検索候補の一覧を描き直す。候補が0件なら一覧を閉じる。
   * 【戻り値】なし
   */
  const renderSuggestions = (): void => {
    suggestionList.replaceChildren(
      ...candidates.map((area, index) => {
        const item = document.createElement('li');
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(index === activeIndex));
        const prefecture = document.createElement('small');
        prefecture.textContent = area.prefecture;
        item.append(area.label, prefecture);
        // click ではなく mousedown で選ぶ。click だと、先に検索欄の blur（フォーカスが外れる）が起きて、
        // 候補の一覧が閉じてしまい、クリックが届かないため
        item.addEventListener('mousedown', (event) => {
          event.preventDefault();
          selectArea(area);
        });
        return item;
      }),
    );
    const isOpen = candidates.length > 0;
    suggestionList.hidden = !isOpen;
    searchInput.setAttribute('aria-expanded', String(isOpen));
  };

  /**
   * 【概要】検索候補の一覧を閉じる。
   * 【戻り値】なし
   */
  const closeSuggestions = (): void => {
    candidates = [];
    activeIndex = -1;
    renderSuggestions();
  };

  /**
   * 【概要】検索候補から地域が選ばれたとき、自動読み込みを止めて、その地域を読み込む。
   * 【引数】area - 選ばれた地域
   * 【戻り値】なし
   */
  const selectArea = (area: BuildingArea): void => {
    searchInput.value = `${area.label}（${area.prefecture}）`;
    closeSuggestions();
    autoLoader.disable(); // 自動で読み込んだ地域をすべて片付けてから、手動で読み込む
    void loadManual(area, true);
  };

  searchInput.addEventListener('input', () => {
    candidates = searchAreas(areas, searchInput.value);
    activeIndex = candidates.length > 0 ? 0 : -1;
    renderSuggestions();
  });

  // キーボード操作：↑↓で候補を移動、Enter で決定、Esc で閉じる
  searchInput.addEventListener('keydown', (event) => {
    if (candidates.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % candidates.length;
      renderSuggestions();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = (activeIndex - 1 + candidates.length) % candidates.length;
      renderSuggestions();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeIndex >= 0) selectArea(candidates[activeIndex]);
    } else if (event.key === 'Escape') {
      closeSuggestions();
    }
  });

  searchInput.addEventListener('blur', closeSuggestions);

  // ---- 読み込み方の切り替え（自動取得 ⇔ 地域選択） ----

  /**
   * 【概要】選ばれている読み込み方に合わせて、検索欄の表示と自動読み込みを切り替える。
   *         地域選択に切り替えても、地域を選ぶまでは、自動で読み込んだ建物をそのまま表示しておく（自動読み込みは一時停止）。
   * 【戻り値】なし
   */
  const applyAreaMode = (): void => {
    if (autoRadio.checked) {
      searchBox.hidden = true;
      closeSuggestions();
      unloadManual(); // 手動で読み込んだ地域を片付けてから、自動に切り替える
      searchInput.value = '';
      autoLoader.enable();
    } else {
      autoLoader.pause(); // 表示中の建物は残し、カメラを動かしても新しい地域は読み込まない
      searchBox.hidden = false;
      searchInput.focus();
      areaStatus.textContent = '地域を検索して選んでください';
    }
  };
  autoRadio.addEventListener('change', applyAreaMode);
  manualRadio.addEventListener('change', applyAreaMode);

  // 検索欄を使えるようにして、最初は「自動」で始める（setInitialView の視点＝東京駅周辺が読み込まれる）
  searchInput.disabled = false;
  searchInput.placeholder = '地域を検索（例：千代田、大阪 中央）';
  autoRadio.checked = true;
  applyAreaMode();
}

// 使い方の説明を、すでに見たかどうかを覚えておく、ブラウザの保存領域（localStorage）のキー
// 操作ガイドを一度見たかどうかを覚えておく、ブラウザの保存領域（localStorage）のキー
const GUIDE_SEEN_KEY = 'plateau-analyzer:guide-seen';

/**
 * 【概要】ダイアログを開き、いつも一番上から見せる。
 * 【引数】dialog - 開くダイアログ
 * 【戻り値】なし
 */
function openDialogAtTop(dialog: HTMLDialogElement): void {
  dialog.showModal();
  dialog.scrollTop = 0; // 前回スクロールした位置が残っていても、先頭に戻す
}

/**
 * 【概要】操作ガイド（使い方の説明）のダイアログを準備する。ヘッダーの「操作ガイド」ボタンで、いつでも開ける。
 *         「閉じる」ボタン・Esc キー・背景のクリックで閉じる。
 * 【戻り値】操作ガイドを開く関数（はじめて同意した直後に、一度だけ自動で開くのに使う）
 */
function setupGuideDialog(): () => void {
  const dialog = document.querySelector<HTMLDialogElement>('#welcomeDialog');
  const helpButton = document.querySelector<HTMLButtonElement>('#helpButton');
  const closeButton = document.querySelector<HTMLButtonElement>('#closeGuideButton');
  if (!dialog || !helpButton || !closeButton) return () => {};

  const open = (): void => openDialogAtTop(dialog);
  helpButton.addEventListener('click', open);
  closeButton.addEventListener('click', () => dialog.close());
  // ダイアログの外側（暗くなった背景）をクリックしても閉じる
  // ※ 背景のクリックも target は dialog 自身になるため、クリックした位置がダイアログの枠の外かどうかで判断する
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom;
    if (!inside) dialog.close();
  });
  return open;
}

/**
 * 【概要】ページを開くたびに（再読み込み・再訪問のときも）、通信量についての了承を求める。
 *         了承するまでは、地図・地形・建物のデータを一切読み込まない（main で、この Promise を待ってから Viewer を作る）。
 *         「利用しない」を選んだ場合は、PLATEAU の公式サイトへ移動する（ボタンはただのリンク）。
 *         了承の結果は保存しない（通信量に上限のある回線で開いたときに、毎回気づけるようにするため）。
 * 【戻り値】了承されたら解決する Promise
 */
function askDataConsent(): Promise<void> {
  const dialog = document.querySelector<HTMLDialogElement>('#consentDialog');
  const agreeButton = document.querySelector<HTMLButtonElement>('#agreeButton');
  if (!dialog || !agreeButton) return Promise.resolve(); // 要素がない場合は、ページが動かなくなるのを避けて、そのまま始める

  // Esc キーでは閉じさせない（閉じると、了承も拒否もしないまま進めてしまうため）
  dialog.addEventListener('cancel', (event) => event.preventDefault());

  return new Promise((resolve) => {
    agreeButton.addEventListener(
      'click',
      () => {
        dialog.close();
        resolve();
      },
      { once: true },
    );
    openDialogAtTop(dialog);
  });
}

/**
 * 【概要】操作ガイドをまだ見たことがなければ、開く（はじめて使う人だけ）。見たことは localStorage に記録する。
 *         localStorage は、プライベートブラウズなどで使えない（例外が出る）ことがあるので、try/catch で囲む（使えない場合は毎回開く）。
 * 【引数】openGuide - 操作ガイドを開く関数
 * 【戻り値】なし
 */
function openGuideOnFirstVisit(openGuide: () => void): void {
  let seen = false;
  try {
    seen = localStorage.getItem(GUIDE_SEEN_KEY) === '1';
    localStorage.setItem(GUIDE_SEEN_KEY, '1');
  } catch {
    seen = false;
  }
  if (!seen) openGuide();
}

/**
 * 【概要】ヘッダーのボタンで、パネルを折りたためるようにする（地図を広く見たいとき用）。
 *         狭い画面（スマホ）では、地図が隠れないように、最初は折りたたんでおく。
 *         スマホで折りたたんだときは、水位のスライダーと浸水棟数だけを残す（style.css で設定）。
 * 【戻り値】なし
 */
function setupPanelToggle(): void {
  const panel = document.querySelector<HTMLElement>('#floodPanel');
  const button = document.querySelector<HTMLButtonElement>('#panelToggle');
  if (!panel || !button) return;

  /**
   * 【概要】パネルの開閉状態を、見た目（data-collapsed 属性）とボタンの読み上げ用の情報に反映する。
   * 【引数】collapsed - 折りたたむなら true
   * 【戻り値】なし
   */
  const setCollapsed = (collapsed: boolean): void => {
    panel.toggleAttribute('data-collapsed', collapsed);
    button.setAttribute('aria-expanded', String(!collapsed));
    // スマホでは、閉じても水位と棟数のミニ表示が残るので、ボタンの説明を「詳しい設定」にする
    const narrow = window.matchMedia('(max-width: 600px)').matches;
    button.setAttribute(
      'aria-label',
      collapsed ? (narrow ? '詳しい設定を開く' : 'パネルを開く') : 'パネルを折りたたむ',
    );
  };

  setCollapsed(window.matchMedia('(max-width: 600px)').matches);
  // 最初の状態が画面に反映された後で、開閉のアニメーションを有効にする（style.css の data-ready）
  requestAnimationFrame(() => panel.setAttribute('data-ready', ''));
  button.addEventListener('click', () => setCollapsed(!panel.hasAttribute('data-collapsed')));
}

/**
 * 【概要】建物タイルの読み込みの進み具合を、パネルに表示する（読み込み中だけ表示し、終わったら隠す）。
 *         データの重い地域では読み込みに時間がかかるため、「止まっているのではなく読み込み中」だと伝える。
 * 【引数】registry - 読み込み済み建物の一覧（進み具合をここから受け取る）
 * 【戻り値】なし
 */
function setupLoadProgress(registry: BuildingRegistry): void {
  const progress = document.querySelector<HTMLElement>('#loadProgress');
  if (!progress) return;

  registry.addProgressListener((pendingTiles) => {
    progress.hidden = pendingTiles === 0;
    progress.textContent = `建物のタイルを読み込み中…（残り ${pendingTiles} 枚）`;
  });
}

/**
 * 【概要】カメラを東京駅の南側上空に置き、北向きに斜めから見下ろす（建物を立体的に見せるため）。
 * 【引数】viewer - 対象の Viewer
 * 【戻り値】なし
 */
function setInitialView(viewer: Viewer): void {
  viewer.camera.setView({
    // fromDegrees(経度, 緯度, 高さ[m]) で、地球中心を原点とする3次元座標（Cartesian3）に変換する。
    destination: Cartesian3.fromDegrees(139.767, 35.665, 1500),
    orientation: {
      heading: CesiumMath.toRadians(0),   // 方位：0度 = 北を向く
      pitch: CesiumMath.toRadians(-35),   // 俯角：-90度で真下、0度で水平。-35度で斜め見下ろし
      roll: 0,
    },
  });
}

/**
 * 【概要】地図上の左クリック地点について、想定水位での浸水深を Rust(Wasm) で計算し、Console に表示する。
 *         initWasm() の完了後に呼ぶこと（完了前に flood_depth を呼ぶとエラーになる）。
 * 【引数】viewer - 対象の Viewer
 * 【戻り値】なし
 */
function setupFloodDepthProbe(viewer: Viewer): void {
  // canvas（Cesium の描画領域）上のマウス・タッチ操作を受け取るハンドラ
  const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);

  handler.setInputAction((click: ScreenSpaceEventHandler.PositionedEvent) => {
    // クリックした画面座標から、カメラを起点に地球へ向かう「光線（Ray）」を作る
    const ray = viewer.camera.getPickRay(click.position);
    if (!ray) return;

    // 光線が「地形」とぶつかる点を求める。
    // scene.pickPosition だと建物の屋上の点が返ることがあるため、
    // 地面の高さが欲しい今回は globe.pick（地形だけを対象にする）を使う。
    const groundPosition = viewer.scene.globe.pick(ray, viewer.scene);
    if (!groundPosition) return; // 宇宙など、地面以外をクリックした場合

    // 地球中心座標（Cartesian3）→ 緯度・経度（ラジアン）・高さ（楕円体高, m）に変換
    const cartographic = Cartographic.fromCartesian(groundPosition);
    const groundHeightM = cartographic.height;

    // 【高さの基準をそろえる】標高で表された水位を、楕円体高に変換してから Rust に渡す。
    // Rust 側（flood_depth）は「すべて楕円体高」という仕様なので、この変換は JS の責任。
    const waterLevelEllipsoidalM = WATER_LEVEL_ORTHOMETRIC_M + APPROX_GEOID_HEIGHT_TOKYO_M;

    // ★ ここで JS → Wasm(Rust) を呼び出す。
    // number（JS）と f64（Rust）は同じ 64bit 浮動小数点なので、コピーも変換もなく値が渡る。
    const depthM = flood_depth(groundHeightM, waterLevelEllipsoidalM);

    console.log(
      `緯度 ${CesiumMath.toDegrees(cartographic.latitude).toFixed(5)}, ` +
        `経度 ${CesiumMath.toDegrees(cartographic.longitude).toFixed(5)} | ` +
        `地面（楕円体高）${groundHeightM.toFixed(2)} m | ` +
        `地面（標高・概算）${(groundHeightM - APPROX_GEOID_HEIGHT_TOKYO_M).toFixed(2)} m | ` +
        `想定水位（標高）${WATER_LEVEL_ORTHOMETRIC_M} m → 浸水深 ${depthM.toFixed(2)} m`,
    );
  }, ScreenSpaceEventType.LEFT_CLICK);
}

/**
 * 【概要】建物をクリックしたとき、その建物の高さに関する属性と、建物位置の地形の高さを Console に並べて表示する。
 *         属性 _zmin が「標高」と「楕円体高」のどちらで記録されているかを、実データで確かめるための調査用。
 * 【引数】viewer - 対象の Viewer
 * 【戻り値】なし
 */
function setupBuildingInspector(viewer: Viewer): void {
  const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);

  handler.setInputAction((click: ScreenSpaceEventHandler.PositionedEvent) => {
    // scene.pick は、クリック位置に描かれている「物体」を返す（地形ではなく、建物などの描画物）。
    // 3D Tiles の建物なら Cesium3DTileFeature が返る。それ以外（地面・空など）は無視する。
    const picked = viewer.scene.pick(click.position);
    if (!(picked instanceof Cesium3DTileFeature)) return;

    // getProperty で、InfoBox に表示されていた属性を名前で取り出せる
    const zMin = Number(picked.getProperty('_zmin'));
    const zMax = Number(picked.getProperty('_zmax'));
    const lon = Number(picked.getProperty('_x')); // 建物の中心の経度（度）
    const lat = Number(picked.getProperty('_y')); // 建物の中心の緯度（度）

    // 建物の中心位置で、読み込み済みの地形の高さ（楕円体高）を取得する。
    // 地形のタイルがまだ読み込まれていない場所では undefined が返る。
    const terrainEllipsoidalM = viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
    if (terrainEllipsoidalM === undefined) {
      console.warn('この位置の地形がまだ読み込まれていません。少しズームしてから再度クリックしてください。');
      return;
    }

    console.log(
      `[建物調査] 緯度 ${lat.toFixed(5)}, 経度 ${lon.toFixed(5)}\n` +
        `  _zmin = ${zMin.toFixed(2)} m / _zmax = ${zMax.toFixed(2)} m（建物の高さ ${(zMax - zMin).toFixed(2)} m）\n` +
        `  地形の高さ（楕円体高）= ${terrainEllipsoidalM.toFixed(2)} m\n` +
        `  差（地形 − _zmin）= ${(terrainEllipsoidalM - zMin).toFixed(2)} m` +
        `  → ≒0 なら _zmin は楕円体高、≒${APPROX_GEOID_HEIGHT_TOKYO_M} なら標高`,
    );

    // この建物が持っている属性名の一覧。今後、ほかに使えそうな属性（建物の高さ、用途など）を探す手がかりにする
    console.log('[建物調査] 属性名の一覧:', picked.getPropertyIds());

    // 公式の浸水想定に関する属性だけを取り出し、値とその型（数値か文字列か）を表に並べる。
    // 浸水想定区域の外にある建物で値がどうなっているか（undefined・空文字・0 など）を確かめるのが目的。
    const floodPropertyIds = picked.getPropertyIds().filter((id) => id.includes('浸水'));
    console.table(
      floodPropertyIds.map((id) => {
        const value: unknown = picked.getProperty(id);
        return { 属性名: id, 値: value, 型: typeof value };
      }),
    );
  }, ScreenSpaceEventType.LEFT_CLICK);
}

// 表示モードの選択肢の値。これ以外の値は、公式シナリオの属性名
const BATHTUB_MODE = 'bathtub'; // バスタブモデル（Rust で計算）
const BATHTUB_STYLE_MODE = 'bathtub-style'; // バスタブモデル（Cesium のスタイル式で色付け・比較用）

// モードごとの注意書き
const MODE_NOTES: Record<'bathtub' | 'bathtubStyle' | 'official', { short: string; detail: string }> = {
  // short：パネルに常に表示する短い説明 / detail：ⓘ ボタンのツールチップに表示する詳しい説明
  bathtub: {
    short: '※ 単純なモデル（バスタブモデル）',
    detail:
      '水位より低い場所は、すべて浸水すると仮定した単純なモデルです。' +
      '堤防や水の流れは考慮しないため、実際の想定より広く浸水します。',
  },
  bathtubStyle: {
    short: '※ 開発者向けの速度比較用モード',
    detail:
      '計算内容はバスタブモデルと同じですが、色付けを Rust ではなく Cesium のスタイル式で行います。' +
      '処理時間は Console（Verbose）の [性能比較] に表示されます。',
  },
  official: {
    short: '※ 行政の浸水想定による浸水深',
    detail:
      '行政の浸水想定（シミュレーション）による、建物ごとの想定浸水深です。' +
      '想定区域の外にある建物は、浸水なしとして表示します。',
  },
};

/**
 * 【概要】バスタブモデルの色付けを、Cesium のスタイル式で表現する。
 *         区分の境界（0.5m・3m）と色は、floodColorizer.ts の classifyDepth・LEVEL_COLORS と同じにする。
 * 【引数】waterLevelM - 水位（標高, m）
 * 【戻り値】タイルセットに設定するスタイル
 */
function createBathtubStyle(waterLevelM: number): Cesium3DTileStyle {
  // スタイル式の中では、${属性名} で建物の属性を参照できる。
  // JS のテンプレート文字列の中に書くので、Cesium 用の ${ は \${ とエスケープする。
  const waterLevel = waterLevelM.toFixed(2);
  return new Cesium3DTileStyle({
    // defines：式の中で使う「変数」を定義する。ここでは浸水深（水位 − 底面の高さ）を depth として定義する
    defines: {
      depth: `${waterLevel} - \${_zmin}`,
    },
    // color：上から順に条件を調べ、最初に当てはまった色を使う。
    // _zmin が欠けている建物は depth が NaN になり、どの比較も false になるので、最後の白になる
    color: {
      conditions: [
        ['${depth} >= 3.0', "color('#ff0000')"],
        ['${depth} >= 0.5', "color('#ff8c1a')"],
        ['${depth} > 0.0', "color('#ffd84d')"],
        ['true', "color('white')"],
      ],
    },
  });
}

/**
 * 【概要】表示モード・水位スライダー・建物一覧の変化に追従して、浸水深の算出と色付けを実行する。
 *         あわせて、Rust 方式とスタイル式方式の処理時間を計測して Console（Verbose）に出す。
 *         - バスタブ（Rust）　 ：_zmin と水位から Rust(Wasm) で浸水深を計算し、差分だけ色を設定する
 *         - バスタブ（スタイル式）：水位を埋め込んだスタイル式を設定し、色付けを Cesium に任せる
 *         - 公式　　　　　　　　：建物の属性に記録された想定浸水深を読み出す（計算はしない）
 * 【引数】viewer   - 計測のためにフレームのイベントを監視する Viewer
 *         registry - 読み込み済み建物の一覧
 *         memory   - Wasm の線形メモリ
 * 【戻り値】なし
 */
function startFloodAnalysis(
  viewer: Viewer,
  registry: BuildingRegistry,
  memory: WebAssembly.Memory,
  buildingCard: BuildingCard,
): void {
  const analyzer = new FloodAnalyzer(memory);
  const colorizer = new FloodColorizer();

  const modeSelect = document.querySelector<HTMLSelectElement>('#floodMode');
  const officialGroup = document.querySelector<HTMLOptGroupElement>('#officialScenarios');
  const bathtubControls = document.querySelector<HTMLElement>('#bathtubControls');
  const slider = document.querySelector<HTMLInputElement>('#waterLevel');
  const valueLabel = document.querySelector<HTMLElement>('#waterLevelValue');
  const stats = document.querySelector<HTMLElement>('#floodStats');
  const modeNote = document.querySelector<HTMLElement>('#modeNote');
  const modeNoteTooltip = document.querySelector<HTMLElement>('#modeNoteTooltip');
  const waterSurfaceToggle = document.querySelector<HTMLInputElement>('#waterSurfaceToggle');
  const waterSurfaceInfo = document.querySelector<HTMLElement>('#waterSurfaceInfo');
  const ratioBar = document.querySelector<HTMLElement>('#floodRatioBar');
  if (
    !modeSelect || !officialGroup || !bathtubControls || !slider || !valueLabel || !stats ||
    !modeNote || !modeNoteTooltip || !waterSurfaceToggle || !waterSurfaceInfo || !ratioBar
  ) {
    console.error('水位パネルの要素が見つかりません。index.html を確認してください。');
    return;
  }

  // 解析モードの選択欄を、地域の検索候補と同じデザインのドロップダウンにする（値は元の select に入る）
  const modeDropdown = enhanceSelect(modeSelect);

  slider.value = String(WATER_LEVEL_ORTHOMETRIC_M);

  // バスタブモデルの水面（3D の半透明の面）。ジオイド高は、読み込んだ建物から推定する
  const waterSurface = new WaterSurface(viewer, analyzer);
  // 建物をクリックしたときは、水面を一時的に隠して調べる（水に沈んだ建物も選べるようにする）
  buildingCard.setPickWrapper((action) => waterSurface.withHidden(action));

  // 前回作った公式シナリオの選択肢（属性名を改行でつないだもの）。変化がなければ作り直さない
  let scenarioKey = '';

  /**
   * 【概要】読み込まれた建物の属性名から「…_浸水深」を集め、公式シナリオの選択肢を作り直す。
   *         地域が変わるとシナリオの種類も変わるため、追加だけでなく、なくなったシナリオの削除も行う。
   * 【戻り値】なし
   */
  const refreshScenarioOptions = (): void => {
    const ids = registry.findPropertyIds((propertyId) => propertyId.endsWith('_浸水深'));
    const key = ids.join('\n');
    if (key === scenarioKey) return;
    scenarioKey = key;

    const selected = modeSelect.value;
    officialGroup.replaceChildren(...ids.map((id) => new Option(id.replace(/_浸水深$/, ''), id)));

    // 選択肢を作り直すと選択が外れるので、元のモードに戻す。
    // 選んでいた公式シナリオが新しい地域にない場合は、バスタブモデルに戻す
    const stillAvailable = selected === BATHTUB_MODE || selected === BATHTUB_STYLE_MODE || ids.includes(selected);
    modeSelect.value = stillAvailable ? selected : BATHTUB_MODE;
  };

  // ---- 計測用の状態：「入力処理の時間」と「直後の1フレームの処理時間」を合わせて測る ----
  let pendingMeasure = false;
  let measuredMode = '';
  let inputMs = 0;
  let frameStart = 0;

  viewer.scene.preUpdate.addEventListener(() => {
    if (pendingMeasure) frameStart = performance.now();
  });

  viewer.scene.postRender.addEventListener(() => {
    if (!pendingMeasure || frameStart === 0) return;
    const frameMs = performance.now() - frameStart;
    pendingMeasure = false;
    frameStart = 0;
    console.debug(
      `[性能比較] ${measuredMode} | 入力処理 ${inputMs.toFixed(2)} ms + 次フレーム ${frameMs.toFixed(2)} ms` +
        ` = 合計 ${(inputMs + frameMs).toFixed(2)} ms`,
    );
  });

  let previousMode = '';

  /**
   * 【概要】現在のモードと水位で色付けを行い、パネルの表示を更新する。処理時間の計測も予約する。
   * 【戻り値】なし
   */
  const update = (): void => {
    const start = performance.now();

    // 建物一覧が変わっていたら、FloodBuffer の作り直し・色の記録のリセット・シナリオの選択肢の更新を行う。
    // （シナリオの選択肢が変わるとモードが変わることがあるので、モードはこの後で読み取る）
    if (analyzer.sync(registry)) {
      colorizer.reset(analyzer.buildingCount);
      refreshScenarioOptions();
      waterSurface.calibrate(); // 建物が変わったら、その場所のジオイド高を推定し直す
    }

    const mode = modeSelect.value;
    const waterLevelM = Number(slider.value);

    // スタイル式モードから別のモードに切り替えたときは、すべてのタイルセットからスタイルを外す。
    // スタイルを外すと Cesium が全建物の色を元（白）に戻すので、色の記録もリセットして全棟を塗り直させる。
    if (mode !== previousMode) {
      if (previousMode === BATHTUB_STYLE_MODE) {
        for (const tileset of registry.tilesets) {
          tileset.style = undefined;
        }
        // スタイルを外すと、Cesium は「次のフレーム」の更新で全建物の色を白に戻す。
        // その前に色を設定しても上書きされてしまうため、次のフレームの描画が終わってから、
        // 色の記録をリセットして全棟を塗り直す
        const removeListener = viewer.scene.postRender.addEventListener(() => {
          removeListener();
          colorizer.reset(analyzer.buildingCount);
          update();
        });
      }
      previousMode = mode;
    }

    // 結果の表示：棟数を数えられるモードは statsHtml（数字を大きく表示）、数えられないモードは statsText を使う
    let statsText = '';
    let statsHtml: string | null = null;
    let floodedRatio = 0; // 浸水した建物の割合（0〜1）。割合を表す棒の幅に使う
    if (mode === BATHTUB_STYLE_MODE) {
      // スタイル式方式：すべてのタイルセットに式を設定するだけ。実際の色付けは、次のフレームで Cesium が行う
      const style = createBathtubStyle(waterLevelM);
      for (const tileset of registry.tilesets) {
        tileset.style = style;
      }
      statsText = '浸水棟数：スタイル式モードでは数えられません（色付けだけを Cesium に任せるため）';
    } else {
      // ※ バスタブ（Rust）の depths は Wasm のメモリを直接のぞくビューなので、ここですぐに使い切る
      const depths =
        mode === BATHTUB_MODE ? analyzer.compute(waterLevelM) : analyzer.readAttributeDepths(mode);
      const { floodedCount } = colorizer.apply(analyzer, depths);
      floodedRatio = analyzer.uniqueBuildingCount > 0 ? floodedCount / analyzer.uniqueBuildingCount : 0;
      // 数値だけを埋め込むので、innerHTML を使っても安全（外部から来た文字列は含まない）
      // 「○○ 棟 / △△ 棟（××%）が浸水」。スマホで折りたたんだときも、母数と割合まで見えるようにする
      // （stat-note の補足だけは、折りたたみ時に隠す：style.css）
      statsHtml =
        `<span class="stat-number">${floodedCount.toLocaleString()}</span> 棟` +
        ` / ${analyzer.uniqueBuildingCount.toLocaleString()} 棟（${(floodedRatio * 100).toFixed(1)}%）が浸水` +
        `<span class="stat-note">（読み込み済みの建物のうち）</span>`;
      // 地域によっては属性 _zmin が欠けている可能性があるので、欠損があれば件数を表示する
      if (analyzer.invalidBuildingCount > 0) {
        statsHtml += `<br><span class="stat-note">_zmin 欠損 ${analyzer.invalidBuildingCount.toLocaleString()} 棟</span>`;
      }
    }

    const isBathtub = mode === BATHTUB_MODE || mode === BATHTUB_STYLE_MODE;
    bathtubControls.hidden = !isBathtub;

    // 水面は、バスタブモデルのときだけ表示する（公式モードは水位という考え方がないため）
    waterSurface.setWaterLevel(waterLevelM);
    waterSurface.setVisible(isBathtub && waterSurfaceToggle.checked);
    const geoid = waterSurface.estimatedGeoidHeightM;
    waterSurfaceInfo.textContent =
      geoid === null
        ? '水面の高さを計算中…（建物と地形の読み込みを待っています）'
        : `ジオイド高 約 ${geoid.toFixed(1)} m で楕円体高に換算（周辺の建物から推定）`;
    valueLabel.textContent = waterLevelM.toFixed(1);
    if (statsHtml !== null) {
      stats.innerHTML = statsHtml;
    } else {
      stats.textContent = statsText;
    }
    ratioBar.style.width = `${(floodedRatio * 100).toFixed(1)}%`;
    const note =
      mode === BATHTUB_MODE ? MODE_NOTES.bathtub
      : mode === BATHTUB_STYLE_MODE ? MODE_NOTES.bathtubStyle
      : MODE_NOTES.official;
    modeNote.textContent = note.short;
    modeNoteTooltip.textContent = note.detail;
    modeDropdown.sync(); // 選択肢の入れ替えで、モードが JavaScript から変わった場合に、表示を合わせる
    buildingCard.refresh(); // 建物カードを開いていれば、浸水深を今のモード・水位で表示し直す

    inputMs = performance.now() - start;
    measuredMode = mode === BATHTUB_MODE ? 'Rust方式' : mode === BATHTUB_STYLE_MODE ? 'スタイル式' : '公式';
    pendingMeasure = true;
  };

  // 建物カードの浸水深は、今のモード・水位で求める（バスタブ：水位 − 地面の標高 / 公式：建物の属性）
  buildingCard.setDepthSource((feature) => {
    const mode = modeSelect.value;
    if (mode === BATHTUB_MODE || mode === BATHTUB_STYLE_MODE) {
      const level = Number(slider.value);
      const zMin = Number(feature.getProperty('_zmin') ?? NaN);
      return {
        label: `想定水位 ${level.toFixed(1)} m のとき（バスタブモデル）`,
        depthM: Number.isFinite(zMin) ? Math.max(0, level - zMin) : null,
      };
    }
    const value: unknown = feature.getProperty(mode);
    return {
      label: mode.replace(/_浸水深$/, ''), // 公式シナリオ名（末尾の「_浸水深」は省く）
      depthM: typeof value === 'number' ? value : 0, // 値がない＝浸水想定区域の外（readAttributeDepths と同じ扱い）
    };
  });

  slider.addEventListener('input', update);
  waterSurfaceToggle.addEventListener('change', update);
  // カメラの移動でジオイド高が推定し直されるので、パネルの表示も更新する
  viewer.camera.moveEnd.addEventListener(update);
  modeSelect.addEventListener('change', update);

  let timerId: number | undefined;
  // 新しく読み込まれた地域の建物にも、浸水の色を鮮やかに見せる描き方を設定する（すぐに反映したいので、待たずに行う）
  registry.addChangeListener(() => applyBuildingShader(registry.tilesets));
  registry.addChangeListener(() => {
    window.clearTimeout(timerId);
    timerId = window.setTimeout(update, 500);
  });

  update();
}

/**
 * 【概要】ⓘ ボタンとツールチップを結びつける。
 *         PC では、マウスを乗せる・キーボードでフォーカスすると表示される（CSS の :hover / :focus-visible）。
 *         スマホでは :hover が使えないため、タップで開閉できるようにする（data-open 属性を付け外しする）。
 * 【引数】button - ⓘ ボタン
 * 【戻り値】なし
 */
function setupTooltip(button: HTMLButtonElement): void {
  const container = button.parentElement;
  if (!container) return;

  button.addEventListener('click', () => {
    container.toggleAttribute('data-open');
  });
  // ボタンからフォーカスが外れたら閉じる（ツールチップの外をタップしたときなど）
  button.addEventListener('blur', () => {
    container.removeAttribute('data-open');
  });
}

/**
 * 【概要】アプリのエントリーポイント。Viewer を生成し、地形とデータカタログを並行して読み込んだあと、
 *         Wasm を初期化して、浸水解析と地域の選択を開始する。
 * 【引数】なし
 * 【戻り値】Promise<void>
 */
async function main(): Promise<void> {
  // 通信量についての同意を得るまでは、地図・地形・建物を読み込まない（Viewer を作った時点で地図の読み込みが始まるため、その前に待つ）
  setupPanelToggle();
  const openGuide = setupGuideDialog();
  await askDataConsent();
  openGuideOnFirstVisit(openGuide); // はじめて使う人だけ、続けて操作ガイドを出す（地図の読み込みは裏で始まる）

  configureCesiumBaseUrl();
  const viewer = createViewer('cesiumContainer');
  setInitialView(viewer);

  // PLATEAU の出典表示（地域を切り替えるたびに追加すると重複するので、最初に1回だけ追加する）
  viewer.creditDisplay.addStaticCredit(
    new Credit('<a href="https://www.mlit.go.jp/plateau/" target="_blank">PLATEAU（国土交通省）</a>', true),
  );

  // 建物の一覧は、地域を切り替えても同じものを使い続ける（タイルセットの追加・削除だけを知らせる）
  const registry = new BuildingRegistry();
  setupLoadProgress(registry);
  const modeNoteInfo = document.querySelector<HTMLButtonElement>('#modeNoteInfo');
  if (modeNoteInfo) setupTooltip(modeNoteInfo);

  // 地形とデータカタログは互いに依存しないので、並行して読み込む
  const [terrainResult, catalogResult] = await Promise.allSettled([
    applyPlateauTerrain(viewer),
    fetchBuildingAreas(),
  ]);
  if (terrainResult.status === 'rejected') {
    console.error('地形（PLATEAU-Terrain）の読み込みに失敗しました:', terrainResult.reason);
  }
  if (catalogResult.status === 'rejected') {
    console.error('データカタログの取得に失敗しました:', catalogResult.reason);
  }

  const wasm = await initWasm();
  // 調査用のクリック処理（コンソールに詳しい値を出す）は、開発中だけ使う
  if (import.meta.env.DEV) {
    setupFloodDepthProbe(viewer);
    setupBuildingInspector(viewer);
  }
  const buildingCard = new BuildingCard(viewer);

  // 浸水解析を先に開始しておく（この時点では建物は0棟。地域が読み込まれると自動で更新される）
  startFloodAnalysis(viewer, registry, wasm.memory, buildingCard);

  if (catalogResult.status === 'fulfilled') {
    setupAreaSelector(viewer, registry, catalogResult.value);
  }

  // ベンチマークは毎回動くと重いので、URL に ?bench を付けたときだけ実行する
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('bench')) {
    runFloodDepthBenchmark(
      1_000_000,
      WATER_LEVEL_ORTHOMETRIC_M + APPROX_GEOID_HEIGHT_TOKYO_M,
      wasm.memory,
    );
    demonstrateDetachedView(wasm.memory);
  }
}

// main() の中で起きた例外（URL の間違い・通信エラーなど）を握りつぶさず Console に出す
main().catch((error) => {
  console.error('初期化に失敗しました:', error);
});