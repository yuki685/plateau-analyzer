import { Color, CustomShader, LightingModel, type Cesium3DTileset } from 'cesium';
import type { FloodAnalyzer } from './floodAnalyzer.ts';

// 浸水深の区分ごとの色。添え字が区分の番号に対応する。浅いほど黄色、深くなるにつれてオレンジ、純粋な赤へと変わる。
// feature.color は建物の元の色に「掛け合わせ」で適用されるため、白を指定すると元の色のままになる。
const LEVEL_COLORS: readonly Color[] = [
  Color.WHITE, // 0: 浸水なし（元の色のまま）
  Color.fromCssColorString('#ffd84d'), // 1: 0.5m 未満（床下浸水の目安）
  Color.fromCssColorString('#ff8c1a'), // 2: 0.5〜3m（床上浸水〜1階が水没する目安）
  Color.fromCssColorString('#ff0000'), // 3: 3m 以上（2階以上に達する目安）
];

/**
 * 建物の描き方（シェーダー）。浸水の色を、クレヨンのような鮮やかな色のまま見せるために使う。
 *
 * 【なぜ必要か】
 *   Cesium の標準の描き方では、光の当たり方（ライティング）で建物の面が暗くなる。
 *   feature.color で純粋な赤（#ff0000）を指定しても、光の当たらない面は暗い赤（えんじ色）に見えてしまう。
 *
 * 【どうしているか】
 *   ライティングを切り（LightingModel.UNLIT）、指定した色をそのまま出す。
 *   ただし、全部の面が同じ明るさだと立体感がなくなるので、面の向き（法線）に応じて 72〜100% の明るさに軽く陰を付ける。
 *   （面が斜め上の決まった方向を向くほど明るい。normalEC は、カメラから見た座標での面の向き）
 */
const BUILDING_SHADER = new CustomShader({
  lightingModel: LightingModel.UNLIT,
  fragmentShaderText: `
    void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
      vec3 n = normalize(fsInput.attributes.normalEC);
      vec3 light = normalize(vec3(0.4, 0.6, 0.7));
      float shade = 0.72 + 0.28 * max(dot(n, light), 0.0);
      material.diffuse *= shade;
    }
  `,
});

/**
 * 【概要】建物のタイルセットに、浸水の色を鮮やかに見せる描き方（BUILDING_SHADER）を設定する。
 *         すでに設定済みのタイルセットは何もしない（地域が読み込まれるたびに呼んでよい）。
 * 【引数】tilesets - 建物のタイルセットの一覧
 * 【戻り値】なし
 */
export function applyBuildingShader(tilesets: readonly Cesium3DTileset[]): void {
  for (const tileset of tilesets) {
    if (tileset.customShader !== BUILDING_SHADER) tileset.customShader = BUILDING_SHADER;
  }
}

/**
 * 【概要】浸水深を4段階の区分に分ける。
 * 【引数】depthM - 浸水深（m）
 * 【戻り値】区分の番号（0: 浸水なし / 1: 0.5m 未満 / 2: 0.5〜3m / 3: 3m 以上）
 */
export function classifyDepth(depthM: number): number {
  if (depthM <= 0) return 0;
  if (depthM < 0.5) return 1;
  if (depthM < 3.0) return 2;
  return 3;
}

/**
 * 【概要】浸水深に応じて、建物（feature）に色を付ける。
 *         前回の区分を覚えておき、区分が変わった建物にだけ色を設定し直す（毎回すべてに設定すると重いため）。
 */
export class FloodColorizer {
  // 各建物に前回設定した区分（-1 は「まだ一度も設定していない」）
  private lastLevels = new Int8Array(0);

  /**
   * 【概要】建物の一覧が作り直されたときに呼び、前回の区分の記録を捨てる（次回はすべての建物に色を設定する）。
   * 【引数】count - 新しい建物数
   * 【戻り値】なし
   */
  reset(count: number): void {
    this.lastLevels = new Int8Array(count).fill(-1);
  }

  /**
   * 【概要】浸水深の配列に従って建物に色を付け、浸水した棟数（重複を除く）を数える。
   * 【引数】analyzer - 建物の取り出しと重複判定に使う解析器
   *         depths   - 各建物の浸水深（analyzer.compute の戻り値。受け取ったらすぐに使い切ること）
   * 【戻り値】floodedCount: 浸水した棟数（重複を除く） / changedCount: 色を設定し直した建物数
   */
  apply(analyzer: FloodAnalyzer, depths: Float64Array): { floodedCount: number; changedCount: number } {
    let floodedCount = 0;
    let changedCount = 0;

    for (let i = 0; i < depths.length; i++) {
      const level = classifyDepth(depths[i]);

      if (level > 0 && analyzer.isPrimary(i)) {
        floodedCount++;
      }

      // 区分が前回と同じなら、色を設定し直さない
      if (level !== this.lastLevels[i]) {
        analyzer.getFeature(i).color = LEVEL_COLORS[level];
        this.lastLevels[i] = level;
        changedCount++;
      }
    }

    return { floodedCount, changedCount };
  }
}