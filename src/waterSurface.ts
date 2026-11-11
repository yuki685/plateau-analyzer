import {
  Cartesian2,
  Cartographic,
  Color,
  EllipsoidSurfaceAppearance,
  GeometryInstance,
  Material,
  Primitive,
  Rectangle,
  RectangleGeometry,
  Math as CesiumMath,
  type Viewer,
} from 'cesium';
import type { FloodAnalyzer } from './floodAnalyzer.ts';
import { isFeatureAlive } from './buildingRegistry.ts';

// ジオイド高の推定に使う建物の範囲（画面中央からの緯度・経度の差、度）。0.02 度 ≒ 約 2km
const SAMPLE_RADIUS_DEG = 0.02;
// ジオイド高の推定に使う建物の数の上限（多すぎると、地形の高さの取得に時間がかかる）
const SAMPLE_LIMIT = 300;
// 推定に必要な最低限の建物の数（少なすぎると、たまたまの値に左右される）
const MIN_SAMPLES = 20;
// 水面を描く範囲が、画面の範囲より何倍広いか（端が見えないように、少し広めに描く）
const EXTENT_MARGIN = 0.5;
// 水面を描く範囲の上限（カメラの真下からの緯度・経度の差、度）。0.15 度 ≒ 約 15km
// 地面とほぼ水平に見ると、画面の範囲は地平線まで（100km 以上）広がる。そのまま描くと、次の GRANULARITY の
// 区切りの数が増えて重くなるため、カメラの近くだけに絞る（遠くは霞んで見えないので、見た目は変わらない）
const MAX_EXTENT_DEG = 0.15;
// 水面を細かく区切る間隔（ラジアン）。0.0005 ≒ 約 3km
// Cesium は、地球の丸みに沿わせるため、長方形をこの間隔で区切り、区切りの間を直線（平面）でつなぐ。
// 既定値は 1 度（約 110km）で、区切りの中央が地球の丸みより最大で数百 m 低くなり、水面が地面の下に沈んで消えてしまう。
// 3km 間隔なら、沈み込みは約 0.2m に収まる
const GRANULARITY_RAD = 0.0005;
// 水面の色（半透明の青。水面より低い地面や、浸水した建物の色が透けて見えるようにする）
const WATER_COLOR = Color.fromCssColorString('#1e88e5').withAlpha(0.45);

/**
 * 【概要】バスタブモデルの水面を、3D の半透明の面として描く。
 *
 * 【仕組み】
 *   水位の高さに、画面を覆う大きさの水平な面を置くだけ。地形との前後関係は Cesium が判定する
 *   （depthTestAgainstTerrain が有効なので、水面より高い地面は水面の上に出て見え、低い地面は水面の下に沈んで見える）。
 *
 * 【Entity ではなく Primitive で描く理由】
 *   Entity の水面は「クリックで選べる物」として扱われ、建物の手前にあるとクリックや選択の判定をふさぐ。
 *   特に、選んだ建物の黄色い輪郭（シルエット）は「その画素に描かれている物の ID」で選ばれた建物かを判定するため、
 *   水面に覆われた部分（水に浸かった部分）だけ輪郭が出なかった。
 *   Primitive なら allowPicking: false で「選べない物」にでき、ID の判定にも加わらない。
 *   代わりに、高さや範囲が変わるたびに作り直す（水面は 100 区画ほどの小さな形なので、作り直しは一瞬で済む）。
 *
 * 【高さの基準】
 *   水位は「標高」で指定されるが、Cesium の座標は「楕円体高」なので、ジオイド高を足して変換する必要がある。
 *   ジオイド高は地域ごとに違う（日本では約 30〜45m）ため、画面の中央付近の建物について
 *   「建物の位置の地形の高さ（楕円体高）− 建物の底面の高さ _zmin（標高）」を求め、その中央値をジオイド高とみなす。
 *   （③-1 で _zmin の高さの基準を調べたときと同じ計算。誤差は ±0.5m 程度の見込み）
 */
export class WaterSurface {
  private readonly viewer: Viewer;
  private readonly analyzer: FloodAnalyzer;
  private primitive: Primitive | null = null; // 今描いている水面（まだ作っていなければ null）
  private builtKey = ''; // 今の水面を作ったときの高さと範囲（変わっていなければ作り直さない）

  private waterLevelOrthometricM = 0; // 水位（標高, m）
  private geoidHeightM: number | null = null; // 推定したジオイド高（まだ推定できていなければ null）
  private extent = Rectangle.fromDegrees(0, 0, 0, 0); // 水面を描く範囲
  private wantedVisible = false; // 表示したいかどうか（ジオイド高が推定できるまでは、実際には表示しない）

  /**
   * 【概要】水面を作る（最初は非表示）。カメラの移動が止まるたびに、描く範囲とジオイド高を更新する。
   * 【引数】viewer   - 対象の Viewer
   *         analyzer - 読み込み済みの建物を持つ解析器（ジオイド高の推定に使う）
   */
  constructor(viewer: Viewer, analyzer: FloodAnalyzer) {
    this.viewer = viewer;
    this.analyzer = analyzer;
    viewer.camera.moveEnd.addEventListener(() => {
      this.updateExtent();
      this.calibrate();
      this.rebuild();
    });
    this.updateExtent();
  }

  /**
   * 【概要】推定したジオイド高を返す（パネルの表示用）。
   * 【戻り値】ジオイド高（m）。まだ推定できていなければ null
   */
  get estimatedGeoidHeightM(): number | null {
    return this.geoidHeightM;
  }

  /**
   * 【概要】水面を一時的に隠して処理を行い、終わったら元に戻す。
   *         クリックした建物を調べる（pick）ときに使う。水面は allowPicking: false でも、クリックの判定で
   *         「手前の面」として残り、水に沈んだ部分の建物が選べなかったため。
   *         pick はその場で（同期的に）描画して判定するので、その間だけ隠せば画面がちらつくことはない。
   * 【引数】action - 水面を隠している間に行う処理
   * 【戻り値】action の戻り値
   */
  withHidden<T>(action: () => T): T {
    const primitive = this.primitive;
    const wasShown = primitive?.show ?? false;
    if (primitive) primitive.show = false;
    try {
      return action();
    } finally {
      if (primitive && !primitive.isDestroyed()) primitive.show = wasShown;
    }
  }

  /**
   * 【概要】水位を変える。
   * 【引数】orthometricM - 水位（標高, m）
   * 【戻り値】なし
   */
  setWaterLevel(orthometricM: number): void {
    this.waterLevelOrthometricM = orthometricM;
    this.rebuild();
  }

  /**
   * 【概要】水面の表示・非表示を切り替える。ジオイド高がまだ推定できていない間は、表示しない。
   * 【引数】visible - 表示したいなら true
   * 【戻り値】なし
   */
  setVisible(visible: boolean): void {
    this.wantedVisible = visible;
    this.rebuild();
  }

  /**
   * 【概要】水面を、今の水位・ジオイド高・範囲で描き直す。どれも変わっていなければ、表示の切り替えだけ行う。
   * 【戻り値】なし
   */
  private rebuild(): void {
    const show = this.wantedVisible && this.geoidHeightM !== null;
    if (!show) {
      if (this.primitive) this.primitive.show = false;
      return;
    }

    const height = this.ellipsoidalHeight();
    const e = this.extent;
    const key = `${height.toFixed(2)}|${e.west}|${e.south}|${e.east}|${e.north}`;
    if (this.primitive && key === this.builtKey) {
      this.primitive.show = true;
      return;
    }

    // 前の水面を片付ける（primitives.remove は、取り除いた Primitive を破棄する）
    if (this.primitive) this.viewer.scene.primitives.remove(this.primitive);
    this.primitive = this.viewer.scene.primitives.add(
      new Primitive({
        geometryInstances: new GeometryInstance({
          geometry: new RectangleGeometry({
            rectangle: Rectangle.clone(e),
            height,
            granularity: GRANULARITY_RAD,
            vertexFormat: EllipsoidSurfaceAppearance.VERTEX_FORMAT,
          }),
        }),
        appearance: new EllipsoidSurfaceAppearance({
          material: Material.fromType('Color', { color: WATER_COLOR }),
          aboveGround: true, // 地面より上にある面として描く（下から見たときも表示される）
        }),
        allowPicking: false, // クリックや選択の判定に加えない（建物の選択と輪郭を邪魔しない）
        asynchronous: false, // すぐに作って表示する（既定の非同期だと、スライダーを動かしたときに一瞬消える）
      }),
    ) as Primitive;
    this.builtKey = key;
  }

  /**
   * 【概要】画面の中央付近の建物から、ジオイド高を推定し直す（建物の一覧が変わったときや、カメラが移動したときに呼ぶ）。
   *         推定に十分な建物がない場合は、前回の値をそのまま使う。
   * 【戻り値】なし
   */
  calibrate(): void {
    const center = this.screenCenter();
    if (!center) return;

    const differences: number[] = [];
    const count = this.analyzer.buildingCount;
    for (let i = 0; i < count && differences.length < SAMPLE_LIMIT; i++) {
      const feature = this.analyzer.getFeature(i);
      // カメラの移動直後は、破棄されたタイルの建物が、まだ一覧に残っていることがある（一覧の更新は少し後）
      if (!isFeatureAlive(feature)) continue;
      const lon = Number(feature.getProperty('_x'));
      const lat = Number(feature.getProperty('_y'));
      if (Math.abs(lon - center.lon) > SAMPLE_RADIUS_DEG || Math.abs(lat - center.lat) > SAMPLE_RADIUS_DEG) {
        continue;
      }
      const zMin = Number(feature.getProperty('_zmin'));
      // 建物の位置の地形の高さ（楕円体高）。地形のタイルがまだ読み込まれていない場所では undefined
      const terrainM = this.viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
      if (terrainM === undefined || Number.isNaN(zMin)) continue;
      differences.push(terrainM - zMin);
    }
    if (differences.length < MIN_SAMPLES) return;

    // 平均ではなく中央値を使う（坂道に建つ建物など、外れた値の影響を受けにくくするため）
    differences.sort((a, b) => a - b);
    this.geoidHeightM = differences[Math.floor(differences.length / 2)];
    this.setVisible(this.wantedVisible);
  }

  /**
   * 【概要】水面の高さ（楕円体高）を求める。毎フレーム Cesium から呼ばれる。
   * 【戻り値】楕円体高（m）
   */
  private ellipsoidalHeight(): number {
    return this.waterLevelOrthometricM + (this.geoidHeightM ?? 0);
  }

  /**
   * 【概要】画面に映っている範囲より少し広い範囲を、水面を描く範囲にする。
   *         ただし、カメラの真下から MAX_EXTENT_DEG を超える部分は切り捨てる。
   * 【戻り値】なし
   */
  private updateExtent(): void {
    const view = this.viewer.camera.computeViewRectangle();
    if (!view) return; // 宇宙を向いているなど、地球が映っていない
    const marginLon = view.width * EXTENT_MARGIN;
    const marginLat = view.height * EXTENT_MARGIN;

    // カメラの真下の地点を中心に、上下左右 MAX_EXTENT_DEG までに制限する
    const camera = this.viewer.camera.positionCartographic;
    const limit = CesiumMath.toRadians(MAX_EXTENT_DEG);
    const west = Math.max(view.west - marginLon, camera.longitude - limit);
    const south = Math.max(view.south - marginLat, camera.latitude - limit);
    const east = Math.min(view.east + marginLon, camera.longitude + limit);
    const north = Math.min(view.north + marginLat, camera.latitude + limit);
    // 画面の範囲とカメラの近くが重ならない（高い所から遠くを見ている）場合は、カメラの近くをそのまま使う
    this.extent =
      west < east && south < north
        ? new Rectangle(west, south, east, north)
        : new Rectangle(camera.longitude - limit, camera.latitude - limit, camera.longitude + limit, camera.latitude + limit);
  }

  /**
   * 【概要】画面の中央が、地上のどの緯度・経度にあたるかを求める。
   * 【戻り値】緯度・経度（度）。空を向いているなど、地上にあたらなければ null
   */
  private screenCenter(): { lon: number; lat: number } | null {
    const canvas = this.viewer.scene.canvas;
    const position = this.viewer.camera.pickEllipsoid(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    if (!position) return null;
    const cartographic = Cartographic.fromCartesian(position);
    return { lon: CesiumMath.toDegrees(cartographic.longitude), lat: CesiumMath.toDegrees(cartographic.latitude) };
  }
}
