import type { Cesium3DTile, Cesium3DTileFeature, Cesium3DTileset } from 'cesium';

/**
 * 【概要】3D Tiles のタイルの読み込み・破棄に追従して、「いま読み込まれている建物」の一覧を管理する。
 *         一覧が変わるたびに版番号（changeVersion）を増やし、登録されたリスナーに通知する。
 *
 * 【注意】Cesium は、画面に必要なタイルだけを読み込み、不要になったタイルは破棄する。
 *         破棄されたタイルの建物（feature）を使い続けると、すでに解放されたオブジェクトを触ることになるため、
 *         tileUnload で必ず一覧から外す。
 */
export class BuildingRegistry {
  // タイル → そのタイルに含まれる建物（feature）の一覧
  private readonly featuresByTile = new Map<Cesium3DTile, Cesium3DTileFeature[]>();
 // 監視しているタイルセット（スタイル式を設定するために外から参照する）
  readonly tileset: Cesium3DTileset;
  // 一覧が変わるたびに増える番号。利用側は「前回から変わったか」をこの番号で判定する
  private version = 0;
  private readonly listeners: Array<() => void> = [];

  /**
   * 【概要】タイルセットの読み込み・破棄イベントの監視を開始する。
   *         タイルの読み込みは描画が始まると同時に始まるため、primitives.add より「前」に生成すること。
   * 【引数】tileset - 監視する 3D Tiles のタイルセット
   */
  constructor(tileset: Cesium3DTileset) {
    this.tileset = tileset;
    tileset.tileLoad.addEventListener((tile: Cesium3DTile) => this.handleTileLoad(tile));
    tileset.tileUnload.addEventListener((tile: Cesium3DTile) => this.handleTileUnload(tile));
  }

  /**
   * 【概要】一覧の版番号を返す。一覧が変わるたびに1ずつ増える。
   * 【戻り値】版番号
   */
  get changeVersion(): number {
    return this.version;
  }

  /**
   * 【概要】一覧が変わったときに呼ばれる関数を登録する。
   * 【引数】listener - 一覧が変わったときに呼ばれる関数
   * 【戻り値】なし
   */
  addChangeListener(listener: () => void): void {
    this.listeners.push(listener);
  }

  /**
   * 【概要】いま読み込まれている全タイルの建物を、1本の配列にまとめて返す。
   * 【戻り値】建物（feature）の配列。呼び出した時点のコピーなので、後から一覧が変わっても影響を受けない
   */
  getAllFeatures(): Cesium3DTileFeature[] {
    const all: Cesium3DTileFeature[] = [];
    for (const features of this.featuresByTile.values()) {
      // 1タイルに数千棟入っていることもあるため、スプレッド構文（push(...features)）ではなくループで追加する
      for (const feature of features) {
        all.push(feature);
      }
    }
    return all;
  }

    /**
   * 【概要】読み込み済みの建物が持つ属性名のうち、条件に合うものを重複なく集めて返す。
   *         同じタイルの建物は同じ属性名の一覧を持つため、各タイルの先頭の1棟だけを調べる（全棟を調べると重いため）。
   * 【引数】predicate - 集めたい属性名なら true を返す関数
   * 【戻り値】条件に合う属性名の配列（名前順）
   */
  findPropertyIds(predicate: (id: string) => boolean): string[] {
    const ids = new Set<string>();
    for (const features of this.featuresByTile.values()) {
      for (const id of features[0].getPropertyIds()) {
        if (predicate(id)) ids.add(id);
      }
    }
    return [...ids].sort();
  }

  /**
   * 【概要】タイルが読み込まれたとき、そのタイルに含まれる建物を一覧に追加する。
   * 【引数】tile - 読み込まれたタイル
   * 【戻り値】なし
   */
  private handleTileLoad(tile: Cesium3DTile): void {
    const content = tile.content;
    const features: Cesium3DTileFeature[] = [];
    // featuresLength はタイル内の建物数。getFeature(i) で i 番目の建物を取り出せる
    for (let i = 0; i < content.featuresLength; i++) {
      features.push(content.getFeature(i));
    }
    if (features.length === 0) return; // 建物を含まないタイル（目次だけのタイルなど）は無視する

    this.featuresByTile.set(tile, features);
    this.notifyChanged();
  }

  /**
   * 【概要】タイルが破棄される直前に、そのタイルの建物を一覧から外す。
   * 【引数】tile - 破棄されるタイル
   * 【戻り値】なし
   */
  private handleTileUnload(tile: Cesium3DTile): void {
    if (this.featuresByTile.delete(tile)) {
      this.notifyChanged();
    }
  }

  /**
   * 【概要】版番号を増やし、登録されたリスナーに一覧の変化を知らせる。
   * 【戻り値】なし
   */
  private notifyChanged(): void {
    this.version++;
    for (const listener of this.listeners) {
      listener();
    }
  }
}