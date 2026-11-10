import type { Cesium3DTile, Cesium3DTileFeature, Cesium3DTileset } from 'cesium';

/**
 * 【概要】複数の 3D Tiles タイルセットについて、タイルの読み込み・破棄に追従して、
 *         「いま読み込まれている建物」の一覧を管理する。
 *         一覧が変わるたびに版番号（changeVersion）を増やし、登録されたリスナーに通知する。
 *
 * 【注意】Cesium は、画面に必要なタイルだけを読み込み、不要になったタイルは破棄する。
 *         破棄されたタイルの建物（feature）を使い続けると、すでに解放されたオブジェクトを触ることになるため、
 *         tileUnload で必ず一覧から外す。タイルセットごと破棄するときは、先に removeTileset を呼ぶこと。
 */
/**
 * 【概要】建物（feature）が、まだ使える状態かどうかを調べる。
 *         タイルが破棄されると、その中の建物の中身（content）も破棄され、属性や色を触るとエラーになる
 *         （Cesium の内部で「undefined の featureTables を読もうとした」エラーになる）。
 *         描画の途中でこのエラーが出ると、Cesium は描画を止めてしまうので、建物を持ち続ける処理は、使う前にこれで確かめる。
 * 【引数】feature - 調べる建物
 * 【戻り値】使えるなら true、タイルが破棄されていれば false
 */
export function isFeatureAlive(feature: Cesium3DTileFeature): boolean {
  // content（建物が入っているタイルの中身）は、Cesium の実行時には存在するが、型定義では非公開（@private）扱いで載っていない。
  // そのため、必要な形（isDestroyed を持つ）だけを型として書いて読み取る
  const content = (feature as unknown as { content?: { isDestroyed(): boolean } }).content;
  return content !== undefined && !content.isDestroyed();
}

export class BuildingRegistry {
  // タイル → そのタイルに含まれる建物（feature）の一覧
  private readonly featuresByTile = new Map<Cesium3DTile, Cesium3DTileFeature[]>();
  // 監視中のタイルセット → 監視をやめるための関数の一覧（addEventListener の戻り値）
  private readonly subscriptions = new Map<Cesium3DTileset, Array<() => void>>();
  // 一覧が変わるたびに増える番号。利用側は「前回から変わったか」をこの番号で判定する
  private version = 0;
  private readonly listeners: Array<() => void> = [];
  // タイルセット → 読み込み待ち・処理中のタイル数（loadProgress イベントで更新する）
  private readonly pendingByTileset = new Map<Cesium3DTileset, number>();
  private readonly progressListeners: Array<(pendingTiles: number) => void> = [];

  /**
   * 【概要】一覧の版番号を返す。一覧が変わるたびに1ずつ増える。
   * 【戻り値】版番号
   */
  get changeVersion(): number {
    return this.version;
  }

  /**
   * 【概要】監視中のタイルセットの一覧を返す（スタイル式の設定などに使う）。
   * 【戻り値】タイルセットの配列
   */
  get tilesets(): Cesium3DTileset[] {
    return [...this.subscriptions.keys()];
  }

  /**
   * 【概要】タイルセットの監視を開始する。
   *         タイルの読み込みは描画が始まると同時に始まるため、primitives.add より「前」に呼ぶこと。
   * 【引数】tileset - 監視する 3D Tiles のタイルセット
   * 【戻り値】なし
   */
  addTileset(tileset: Cesium3DTileset): void {
    if (this.subscriptions.has(tileset)) return;

    // addEventListener は「監視をやめるための関数」を返すので、removeTileset で使うために保存しておく
    const unsubscribers = [
      tileset.tileLoad.addEventListener((tile: Cesium3DTile) => this.handleTileLoad(tile)),
      tileset.tileUnload.addEventListener((tile: Cesium3DTile) => this.handleTileUnload(tile)),
      // loadProgress は「読み込み待ちのリクエスト数」と「受信後に処理中のタイル数」を知らせてくれる
      tileset.loadProgress.addEventListener((numberOfPendingRequests: number, numberOfTilesProcessing: number) =>
        this.handleLoadProgress(tileset, numberOfPendingRequests + numberOfTilesProcessing),
      ),
    ];
    this.subscriptions.set(tileset, unsubscribers);
  }

  /**
   * 【概要】タイルセットの監視をやめ、そのタイルセットの建物をすべて一覧から外す。
   *         タイルセットを破棄する（primitives.remove など）より「前」に呼ぶこと。
   * 【引数】tileset - 監視をやめるタイルセット
   * 【戻り値】なし
   */
  removeTileset(tileset: Cesium3DTileset): void {
    const unsubscribers = this.subscriptions.get(tileset);
    if (!unsubscribers) return;

    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    this.subscriptions.delete(tileset);
    if (this.pendingByTileset.delete(tileset)) {
      this.notifyProgress();
    }

    // Map をループしながら削除すると読み飛ばしが起きうるため、先にキーを配列にコピーしてから調べる
    let removed = false;
    for (const tile of [...this.featuresByTile.keys()]) {
      if (tile.tileset === tileset) {
        this.featuresByTile.delete(tile);
        removed = true;
      }
    }
    if (removed) {
      this.notifyChanged();
    }
  }

  /**
   * 【概要】建物タイルの読み込みの進み具合が変わったときに呼ばれる関数を登録する。
   * 【引数】listener - 残りのタイル数（全タイルセットの合計）を受け取る関数。0 なら読み込み完了
   * 【戻り値】なし
   */
  addProgressListener(listener: (pendingTiles: number) => void): void {
    this.progressListeners.push(listener);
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
   * 【概要】タイルセットの読み込みの進み具合を記録し、全タイルセットの合計をリスナーに知らせる。
   * 【引数】tileset      - 進み具合が変わったタイルセット
   *         pendingTiles - そのタイルセットの残りのタイル数
   * 【戻り値】なし
   */
  private handleLoadProgress(tileset: Cesium3DTileset, pendingTiles: number): void {
    this.pendingByTileset.set(tileset, pendingTiles);
    this.notifyProgress();
  }

  /**
   * 【概要】全タイルセットの残りのタイル数を合計して、進み具合のリスナーに知らせる。
   * 【戻り値】なし
   */
  private notifyProgress(): void {
    let total = 0;
    for (const pending of this.pendingByTileset.values()) {
      total += pending;
    }
    for (const listener of this.progressListeners) {
      listener(total);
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