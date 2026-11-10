import { Cartesian2, Cartographic, Cesium3DTileset, Math as CesiumMath, type Viewer } from 'cesium';
import type { BuildingRegistry } from './buildingRegistry.ts';
import type { BuildingArea } from './plateauCatalog.ts';
import { lookupMunicipalityCode } from './reverseGeocoder.ts';

// 同時に読み込む地域の上限（多すぎるとメモリと通信量が増える）
const MAX_ACTIVE_AREAS = 4;
// カメラがこれより高いときは読み込まない（全国を見渡すときに、大量の地域を読み込まないため）
const MAX_LOAD_HEIGHT_M = 20_000;
// タイルセット1つあたりのキャッシュの上限。既定（512MB）のまま4地域を読み込むと、最大2GBになりうるため
const TILESET_CACHE_BYTES = 128 * 1024 * 1024;
// 市区町村を調べる画面上の位置（画面の幅・高さに対する割合）。先頭ほど優先して読み込む
const SAMPLE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5], // 中央
  [0.25, 0.75], // 左下
  [0.75, 0.75], // 右下
  [0.25, 0.35], // 左上
  [0.75, 0.35], // 右上
];

/**
 * 【概要】カメラが映している場所の市区町村を調べ、その地域の建物（3D Tiles）を自動で読み込み・片付ける。
 *         カメラの移動が止まるたびに（camera.moveEnd）、読み込むべき地域を判断し直す。
 */
export class AutoAreaLoader {
  private readonly viewer: Viewer;
  private readonly registry: BuildingRegistry;
  // 市区町村コード → 地域の情報
  private readonly areasByCode: Map<string, BuildingArea>;
  // 状況が変わったときに、表示用のメッセージを知らせる先
  private readonly onStatusChange: (message: string) => void;

  // 読み込み済みの地域（市区町村コード → タイルセット）
  private readonly active = new Map<string, Cesium3DTileset>();
  // 読み込み中の地域の市区町村コード
  private readonly loading = new Set<string>();
  // 最新の判断で「読み込むべき」とされた地域の市区町村コード（中央に近い順）
  private wantedCodes: string[] = [];

  private enabled = false;
  // refresh を始めるたびに増える番号。待っている間に新しい refresh が始まったら、古い結果は捨てる
  private refreshSeq = 0;
  private removeMoveEndListener: (() => void) | null = null;

  /**
   * 【概要】自動読み込みの管理役を生成する（この時点では、まだ動き始めない）。
   * 【引数】viewer         - 対象の Viewer
   *         registry       - 読み込み済み建物の一覧（タイルセットの追加・削除をここに知らせる）
   *         areas          - 読み込める地域の一覧（データカタログから取得したもの）
   *         onStatusChange - 状況が変わったときに、表示用のメッセージを受け取る関数
   */
  constructor(
    viewer: Viewer,
    registry: BuildingRegistry,
    areas: BuildingArea[],
    onStatusChange: (message: string) => void,
  ) {
    this.viewer = viewer;
    this.registry = registry;
    this.areasByCode = new Map(areas.map((area) => [area.code, area]));
    this.onStatusChange = onStatusChange;
  }

  /**
   * 【概要】自動読み込みを開始する（pause で一時停止していた場合は、再開する）。
   *         カメラの移動が止まるたびに、読み込む地域を判断し直す。
   * 【戻り値】なし
   */
  enable(): void {
    if (this.enabled && this.removeMoveEndListener) return; // すでに動いている
    this.enabled = true;
    this.removeMoveEndListener = this.viewer.camera.moveEnd.addEventListener(() => {
      void this.refresh();
    });
    void this.refresh(); // 開始した時点のカメラ位置で、1回判断する
  }

  /**
   * 【概要】自動読み込みを一時停止する。読み込んだ地域は片付けずに表示したまま、新しい地域を読み込まなくなる。
   *         （「地域選択」に切り替えてから、地域を選ぶまでの間に使う）
   * 【戻り値】なし
   */
  pause(): void {
    if (!this.enabled) return;
    this.removeMoveEndListener?.();
    this.removeMoveEndListener = null;
    this.refreshSeq++; // 実行中の refresh があれば、その結果を無効にする
  }

  /**
   * 【概要】自動読み込みを止め、自動で読み込んだ地域をすべて片付ける。
   * 【戻り値】なし
   */
  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.removeMoveEndListener?.();
    this.removeMoveEndListener = null;
    this.refreshSeq++; // 実行中の refresh があれば、その結果を無効にする
    this.wantedCodes = [];
    for (const code of [...this.active.keys()]) {
      this.unload(code);
    }
  }

  /**
   * 【概要】カメラが映している市区町村を調べ、読み込むべき地域を決めて、読み込み・片付けを行う。
   * 【戻り値】Promise<void>
   */
  private async refresh(): Promise<void> {
    const seq = ++this.refreshSeq;

    const height = this.viewer.camera.positionCartographic.height;
    if (height > MAX_LOAD_HEIGHT_M) {
      this.onStatusChange(`カメラが高すぎます（約 ${(height / 1000).toFixed(0)} km）。ズームインすると建物を読み込みます`);
      return;
    }

    // 画面上の各位置の市区町村コードを、並行して調べる
    let codes: Array<string | null>;
    try {
      codes = await Promise.all(
        this.samplePoints().map((point) => lookupMunicipalityCode(point.lat, point.lon)),
      );
    } catch (error) {
      console.error('市区町村の判定（逆ジオコーダ）に失敗しました:', error);
      return;
    }

    // 待っている間に、新しい refresh が始まった、または自動読み込みが止められた場合は、この結果を捨てる
    if (seq !== this.refreshSeq || !this.enabled) return;

    // カタログに建物データがある地域だけを、重複を除き、中央に近い順に最大 MAX_ACTIVE_AREAS 件まで選ぶ
    const wanted: string[] = [];
    for (const code of codes) {
      if (code !== null && this.areasByCode.has(code) && !wanted.includes(code)) {
        wanted.push(code);
      }
    }
    this.wantedCodes = wanted.slice(0, MAX_ACTIVE_AREAS);

    // 不要になった地域を片付けてから、新しく必要になった地域を読み込む（メモリの使用量を先に減らすため）
    for (const code of [...this.active.keys()]) {
      if (!this.wantedCodes.includes(code)) this.unload(code);
    }
    for (const code of this.wantedCodes) {
      if (!this.active.has(code) && !this.loading.has(code)) void this.load(code);
    }
    this.reportStatus();
  }

  /**
   * 【概要】SAMPLE_POINTS の画面上の各位置が、地上のどの緯度・経度にあたるかを求める。
   * 【戻り値】緯度・経度（度）の配列。空など、地上にあたらない位置は含まない
   */
  private samplePoints(): Array<{ lat: number; lon: number }> {
    const canvas = this.viewer.scene.canvas;
    const points: Array<{ lat: number; lon: number }> = [];
    for (const [fx, fy] of SAMPLE_POINTS) {
      // pickEllipsoid：画面上の位置からまっすぐ光線を飛ばし、地球の楕円体とぶつかる点を求める（空なら undefined）
      const position = this.viewer.camera.pickEllipsoid(
        new Cartesian2(canvas.clientWidth * fx, canvas.clientHeight * fy),
      );
      if (!position) continue;
      const cartographic = Cartographic.fromCartesian(position);
      points.push({
        lat: CesiumMath.toDegrees(cartographic.latitude),
        lon: CesiumMath.toDegrees(cartographic.longitude),
      });
    }
    return points;
  }

  /**
   * 【概要】指定した地域の建物を読み込み、シーンに追加する。
   * 【引数】code - 市区町村コード
   * 【戻り値】Promise<void>
   */
  private async load(code: string): Promise<void> {
    const area = this.areasByCode.get(code);
    if (!area) return;

    this.loading.add(code);
    this.reportStatus();
    try {
      const tileset = await Cesium3DTileset.fromUrl(area.url, { cacheBytes: TILESET_CACHE_BYTES });

      // 読み込みを待っている間に、カメラが移動して不要になっていたら、シーンに追加せずに破棄する
      if (!this.enabled || !this.wantedCodes.includes(code)) {
        tileset.destroy();
        return;
      }

      // ★ 監視は primitives.add より「前」に始める（最初のタイルの tileLoad を取り逃さないため）
      this.registry.addTileset(tileset);
      this.viewer.scene.primitives.add(tileset);
      this.active.set(code, tileset);
    } catch (error) {
      console.error(`${area.label} の建物の読み込みに失敗しました:`, error);
    } finally {
      this.loading.delete(code);
      this.reportStatus();
    }
  }

  /**
   * 【概要】指定した地域のタイルセットを片付ける。
   *         先に一覧から外し（監視をやめ）、その後でシーンから取り除く（取り除くと破棄されるため）。
   * 【引数】code - 市区町村コード
   * 【戻り値】なし
   */
  private unload(code: string): void {
    const tileset = this.active.get(code);
    if (!tileset) return;
    this.registry.removeTileset(tileset);
    this.viewer.scene.primitives.remove(tileset);
    this.active.delete(code);
  }

  /**
   * 【概要】読み込み済み・読み込み中の地域を、表示用のメッセージにして知らせる。
   * 【戻り値】なし
   */
  private reportStatus(): void {
    const toLabel = (code: string): string => this.areasByCode.get(code)?.label ?? code;
    const loaded = [...this.active.keys()].map(toLabel);
    const loading = [...this.loading].map(toLabel);
    let message = `読み込み済み：${loaded.length > 0 ? loaded.join('、') : 'なし'}`;
    if (loading.length > 0) {
      message += ` ／ 読み込み中：${loading.join('、')}`;
    }
    this.onStatusChange(message);
  }
}