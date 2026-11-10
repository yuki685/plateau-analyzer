import type { Cesium3DTileFeature } from 'cesium';
import { FloodBuffer } from '../wasm/pkg/plateau_analyzer.js';
import type { BuildingRegistry } from './buildingRegistry.ts';

/**
 * 【概要】読み込まれた建物の底面の高さ（_zmin）を Wasm の FloodBuffer に流し込み、
 *         水位に対する各建物の浸水深を Rust で計算する。
 *
 * 【高さの基準】_zmin は「標高」（③-1 の調査で確認済み）。
 *              そのため、compute に渡す水位も「標高」で指定する（ジオイド高での変換は不要）。
 *
 * 【メモリの注意（ゼロコピー）】
 *   - FloodBuffer の確保で、Wasm の線形メモリが拡張されうる → ビューは確保の「後」に作る
 *   - compute が返すビューは、次に Wasm 側でメモリ確保が起きると使えなくなる → 受け取ったらすぐ使い切る
 */
export class FloodAnalyzer {
  private readonly memory: WebAssembly.Memory;
  private buffer: FloodBuffer | null = null;
  private features: Cesium3DTileFeature[] = [];
  // 最後に同期したときの BuildingRegistry の版番号（-1 は「まだ一度も同期していない」）
  private syncedVersion = -1;
  private invalidCount = 0;
  private uniqueCount = 0;

  /**
   * 【概要】解析器を生成する。
   * 【引数】memory - Wasm の線形メモリ（initWasm() の戻り値に含まれる）
   */
  constructor(memory: WebAssembly.Memory) {
    this.memory = memory;
  }

  /** 【概要】FloodBuffer に入っている建物の数を返す（重複を含む）。 */
  get buildingCount(): number {
    return this.features.length;
  }

  /** 【概要】gml_id（建物の固有ID）で数えた、重複のない建物の数を返す。 */
  get uniqueBuildingCount(): number {
    return this.uniqueCount;
  }

  /** 【概要】_zmin が読み取れなかった建物の数を返す（これらは「浸水しない」扱いになる）。 */
  get invalidBuildingCount(): number {
    return this.invalidCount;
  }

  /**
   * 【概要】BuildingRegistry の建物一覧が前回から変わっていれば、FloodBuffer を作り直して _zmin を書き込む。
   * 【引数】registry - 読み込み済み建物の一覧
   * 【戻り値】作り直した場合は true、変化がなく何もしなかった場合は false
   */
  sync(registry: BuildingRegistry): boolean {
    if (registry.changeVersion === this.syncedVersion) return false;

    this.features = registry.getAllFeatures();
    const count = this.features.length;

    // 古い置き場を解放してから、新しい建物数ぶんの置き場を確保する。
    // ★ この確保で線形メモリが拡張されうるので、ビューは必ずこの「後」に作る。
    this.buffer?.free();
    this.buffer = new FloodBuffer(count);

    // 置き場の grounds を直接のぞくビュー（コピーではない）。ここへ書けば、そのまま Rust から読める。
    const grounds = new Float64Array(this.memory.buffer, this.buffer.grounds_ptr(), count);
    this.invalidCount = 0;
    for (let i = 0; i < count; i++) {
      const zMin = Number(this.features[i].getProperty('_zmin'));
      if (Number.isNaN(zMin)) {
        // 属性が欠けている建物は、底面を「無限に高い」とみなし、どの水位でも浸水しない扱いにする。
        // （黙って 0m 扱いにすると、海抜 0m の建物として誤って浸水判定されてしまうため）
        grounds[i] = Number.POSITIVE_INFINITY;
        this.invalidCount++;
      } else {
        grounds[i] = zMin;
      }
    }

    // 親タイルと子タイルに同じ建物が入っている場合があるため、固有ID で重複を数えておく（調査用）
    this.uniqueCount = new Set(this.features.map((feature) => feature.getProperty('gml_id'))).size;

    this.syncedVersion = registry.changeVersion;
    return true;
  }

  /**
   * 【概要】指定した水位で、全建物の浸水深を Rust で計算する。
   * 【引数】waterLevelOrthometricM - 水位（標高, m）
   * 【戻り値】各建物の浸水深（m）を、Wasm のメモリ上で直接のぞくビュー。
   *          並び順は buildingCount の建物の順と同じ。
   *          ※ 次に Wasm 側でメモリ確保が起きると使えなくなるため、受け取ったらすぐに使い切ること
   */
  compute(waterLevelOrthometricM: number): Float64Array {
    if (this.buffer === null) return new Float64Array(0);

    this.buffer.compute(waterLevelOrthometricM); // 境界をまたぐのは1回だけ。配列のコピーは発生しない
    // 結果のビューは「使う直前に」作る
    return new Float64Array(this.memory.buffer, this.buffer.depths_ptr(), this.features.length);
  }
}