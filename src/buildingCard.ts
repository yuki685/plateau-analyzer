import {
  Cesium3DTileFeature,
  Color,
  PostProcessStageLibrary,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  type PostProcessStage,
  type Viewer,
} from 'cesium';
import { classifyDepth } from './floodColorizer.ts';
import { isFeatureAlive } from './buildingRegistry.ts';

/** 【概要】カードに表示する、選んだ建物の浸水深と、その説明（どのモード・水位での値か） */
export interface DepthInfo {
  label: string;
  depthM: number | null; // 計算できない（_zmin の欠損など）場合は null
}

/** 【概要】建物の浸水深を、今の解析モード・水位で求める関数（main.ts の浸水解析から渡す） */
export type DepthSource = (feature: Cesium3DTileFeature) => DepthInfo;

// 浸水深の区分ごとの、色と説明（凡例と同じ区分・色）
const DEPTH_LEVELS = [
  { color: 'rgba(255, 255, 255, 0.25)', text: '浸水なし' },
  { color: '#ffd84d', text: '0.5 m 未満（床下浸水の目安）' },
  { color: '#ff8c1a', text: '0.5〜3 m（床上浸水〜1階が水没する目安）' },
  { color: '#ff0000', text: '3 m 以上（2階以上に達する目安）' },
] as const;

// 「すべての属性」で、英語の属性名を日本語に置き換える表（前置きの「bldg:」「uro:…_uro:」などを省いた名前で引く）
const PROPERTY_LABELS: Record<string, string> = {
  _zmin: '地面の標高（m）',
  _zmax: '建物の上端の標高（m）',
  meshcode: 'メッシュコード',
  feature_type: '地物の種類',
  city_code: '市区町村コード',
  city_name: '市区町村',
  gml_id: 'GML ID',
  name: '名称',
  creationDate: 'データ作成日',
  class: '建物の分類',
  usage: '用途',
  measuredHeight: '計測高さ（m）',
  storeysAboveGround: '地上階数',
  storeysBelowGround: '地下階数',
  address: '住所',
  buildingID: '建物 ID',
  prefecture: '都道府県',
  city: '市区町村（建物 ID）',
  buildingRoofEdgeArea: '図形面積（㎡）',
  fireproofStructureType: '耐火構造の種別',
  urbanPlanType: '都市計画区域',
  areaClassificationType: '区域区分',
  districtsAndZonesType: '用途地域',
  landUseType: '土地利用',
  surveyYear: '調査年',
  geometrySrcDescLod1: '形状の作成方法（LOD1）',
  lodType: 'LOD の種類',
  lod1HeightType: 'LOD1 の高さの取得方法',
  specifiedBuildingCoverageRate: '指定建ぺい率（%）',
  specifiedFloorAreaRate: '指定容積率（%）',
};

/**
 * 【概要】属性の値を表示用の文字列にする。計算誤差で桁が長くなった小数（123.39999999999999 など）は丸める。
 * 【引数】value - 属性の値（文字列）
 * 【戻り値】表示用の文字列
 */
function formatValue(value: string): string {
  if (/^-?\d+\.\d{3,}$/.test(value)) return String(Number(Number(value).toFixed(2)));
  return value;
}

// 「すべての属性」から除く属性（座標の範囲などの内部用の値や、ほかの属性をまとめた JSON の文字列）
const HIDDEN_PROPERTY = /^_(?!zmin$|zmax$)|^attributes$/;

/**
 * 【概要】建物をクリック・タップしたときに、主な属性と浸水深をカードで表示する。
 *         Cesium 標準の InfoBox は、60 個以上の属性をそのまま並べるため長く、スマホでは見切れてしまう。
 *         そのため、よく見る属性だけを見やすく表示し、残りは「すべての属性」に折りたたむ。
 *         選んだ建物は、輪郭を白で光らせて（シルエット）、どの建物かを分かるようにする。
 */
export class BuildingCard {
  private readonly card: HTMLElement;
  private readonly body: HTMLElement; // スクロールする部分（見出しより下）
  private readonly title: HTMLElement;
  private readonly subtitle: HTMLElement;
  private readonly chip: HTMLElement;
  private readonly depthLabel: HTMLElement;
  private readonly depthValue: HTMLElement;
  private readonly depthLevel: HTMLElement;
  private readonly facts: HTMLElement;
  private readonly allSummary: HTMLElement;
  private readonly allList: HTMLElement;
  private readonly highlight: PostProcessStage | null;

  private feature: Cesium3DTileFeature | null = null; // 表示中の建物
  private depthSource: DepthSource | null = null;
  // クリックした物を調べる処理を包む関数（水面を一時的に隠すために使う）。設定されるまでは、そのまま実行する
  private pickWrapper: <T>(action: () => T) => T = (action) => action();

  /**
   * 【概要】カードの要素を取得し、建物のクリック・タップと、閉じる操作を受け付ける。
   * 【引数】viewer - 対象の Viewer
   */
  constructor(viewer: Viewer) {
    const get = (id: string): HTMLElement => {
      const element = document.getElementById(id);
      if (!element) throw new Error(`建物カードの要素 #${id} が見つかりません。index.html を確認してください。`);
      return element;
    };
    this.card = get('buildingCard');
    this.body = get('buildingCardBody');
    this.title = get('buildingCardTitle');
    this.subtitle = get('buildingCardSub');
    this.chip = get('buildingCardChip');
    this.depthLabel = get('buildingCardDepthLabel');
    this.depthValue = get('buildingCardDepth');
    this.depthLevel = get('buildingCardLevel');
    this.facts = get('buildingCardFacts');
    this.allSummary = get('buildingCardAllSummary');
    this.allList = get('buildingCardAll');

    // 選んだ建物の輪郭を光らせる、後処理（ポストプロセス）。対応していない環境では使わない
    this.highlight = null;
    if (PostProcessStageLibrary.isSilhouetteSupported(viewer.scene)) {
      const edge = PostProcessStageLibrary.createEdgeDetectionStage();
      // 白。浸水の色（黄・オレンジ・赤）や青い水面のどれとも重ならず、選んだ建物がはっきり分かる
      edge.uniforms.color = Color.WHITE;
      edge.uniforms.length = 0.01;
      edge.selected = [];
      viewer.scene.postProcessStages.add(PostProcessStageLibrary.createSilhouetteStage([edge]));
      this.highlight = edge;
    }

    // 建物をクリック・タップしたら開き、建物以外（地面・空）なら閉じる
    // ※ LEFT_CLICK は、ドラッグ（地図の移動）のときは発生しないので、地図の操作とは区別される
    const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction((click: ScreenSpaceEventHandler.PositionedEvent) => {
      // 水面（半透明の面）があると、水に沈んだ部分の建物がクリックで選べない。
      // そのため、pickWrapper（main.ts で WaterSurface.withHidden を設定）で水面を一時的に隠してから調べる
      const picked: unknown = this.pickWrapper(() => viewer.scene.pick(click.position));
      if (picked instanceof Cesium3DTileFeature) {
        this.open(picked);
      } else {
        this.close();
      }
    }, ScreenSpaceEventType.LEFT_CLICK);

    // 選んだ建物のタイルが破棄されたら（カメラを動かして画面外に出た、地域を切り替えた、など）、カードを閉じる。
    // 破棄された建物を輪郭表示（highlight.selected）に残したままだと、Cesium の描画の途中でエラーになり、描画が止まる。
    // そのため、毎フレームの描画の前（preUpdate）に確かめる。
    viewer.scene.preUpdate.addEventListener(() => {
      if (this.feature && !isFeatureAlive(this.feature)) this.close();
    });

    get('buildingCardClose').addEventListener('click', () => this.close());
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !this.card.hidden) this.close();
    });
  }

  /**
   * 【概要】クリックした物を調べる処理を包む関数を設定する（水面を一時的に隠して、水に沈んだ建物も選べるようにする）。
   * 【引数】wrapper - 渡された処理を実行して、その戻り値を返す関数
   * 【戻り値】なし
   */
  setPickWrapper(wrapper: <T>(action: () => T) => T): void {
    this.pickWrapper = wrapper;
  }

  /**
   * 【概要】浸水深の求め方を設定する（解析モードや水位が変わっても、カードの浸水深が追従するように）。
   * 【引数】source - 建物の浸水深を求める関数
   * 【戻り値】なし
   */
  setDepthSource(source: DepthSource): void {
    this.depthSource = source;
    this.refresh();
  }

  /**
   * 【概要】カードを開いていれば、浸水深の表示を今のモード・水位で更新する（水位を動かしたときなどに呼ぶ）。
   * 【戻り値】なし
   */
  refresh(): void {
    if (!this.feature || this.card.hidden) return;
    try {
      this.renderDepth(this.feature);
    } catch {
      // 地域の切り替えなどで、建物のタイルが片付けられた（feature が使えなくなった）場合は閉じる
      this.close();
    }
  }

  /**
   * 【概要】カードを閉じ、建物の輪郭の強調を消す。
   * 【戻り値】なし
   */
  close(): void {
    this.card.hidden = true;
    this.feature = null;
    if (this.highlight) this.highlight.selected = [];
  }

  /**
   * 【概要】建物の属性を読み取り、カードに表示する。
   * 【引数】feature - クリック・タップされた建物
   * 【戻り値】なし
   */
  private open(feature: Cesium3DTileFeature): void {
    this.feature = feature;
    if (this.highlight) this.highlight.selected = [feature];

    const text = (id: string): string => {
      const value: unknown = feature.getProperty(id);
      return value === undefined || value === null ? '' : String(value).trim();
    };
    const num = (id: string): number => Number(feature.getProperty(id) ?? NaN);

    // 見出し：名称があれば名称、なければ用途（PLATEAU では、名称のない建物が大半）
    const name = text('gml:name');
    const usage = text('bldg:usage');
    this.title.textContent = name || usage || '建物';
    this.subtitle.textContent = text('bldg:address') || text('city_name');

    this.renderDepth(feature);

    // 主な属性：値がないものは表示しない
    const height = num('bldg:measuredHeight');
    const above = num('bldg:storeysAboveGround');
    const below = num('bldg:storeysBelowGround');
    const zMin = num('_zmin');
    const floors = [
      Number.isFinite(above) && above > 0 ? `地上 ${above} 階` : '',
      Number.isFinite(below) && below > 0 ? `地下 ${below} 階` : '',
    ].filter(Boolean).join(' / ');
    this.renderList(this.facts, [
      ['用途', name ? usage : ''], // 見出しが用途のときは、重ねて表示しない
      ['高さ', Number.isFinite(height) && height > 0 ? `${height.toFixed(1)} m` : ''],
      ['階数', floors],
      ['地面の標高', Number.isFinite(zMin) ? `${zMin.toFixed(1)} m` : ''],
      ['構造', text('uro:BuildingDetailAttribute_uro:fireproofStructureType')],
      ['調査年', text('uro:BuildingDetailAttribute_uro:surveyYear')],
      ['建物 ID', text('uro:BuildingIDAttribute_uro:buildingID')],
    ]);

    // すべての属性：属性名の「uro:BuildingDetailAttribute_uro:」のような、長い前置きは省き、分かるものは日本語にする
    const all = feature
      .getPropertyIds()
      .filter((id) => !HIDDEN_PROPERTY.test(id))
      .map((id): [string, string] => {
        const shortName = id.replace(/^.*uro:|^(bldg|gml|core):/, '');
        return [PROPERTY_LABELS[shortName] ?? shortName, formatValue(text(id))];
      })
      .filter(([, value]) => value !== '');
    this.allSummary.textContent = `すべての属性（${all.length} 件）`;
    this.renderList(this.allList, all);

    this.card.hidden = false;
    this.body.scrollTop = 0; // 別の建物を開いたときは、いつも先頭から見せる
  }

  /**
   * 【概要】浸水深の欄を表示する（区分の色・値・説明）。
   * 【引数】feature - 表示中の建物
   * 【戻り値】なし
   */
  private renderDepth(feature: Cesium3DTileFeature): void {
    const info = this.depthSource?.(feature) ?? { label: '', depthM: null };
    this.depthLabel.textContent = info.label;
    if (info.depthM === null) {
      this.chip.style.background = DEPTH_LEVELS[0].color;
      this.depthValue.textContent = '—';
      this.depthLevel.textContent = '地面の高さが分からないため、計算できません';
      return;
    }
    const level = DEPTH_LEVELS[classifyDepth(info.depthM)];
    this.chip.style.background = level.color;
    this.depthValue.textContent = `${info.depthM.toFixed(2)} m`;
    this.depthLevel.textContent = level.text;
  }

  /**
   * 【概要】「名前：値」の一覧（dl 要素）を作り直す。
   *         値は建物データから来た文字列なので、innerHTML ではなく textContent で入れる（HTML として解釈させない）。
   * 【引数】list  - 一覧を入れる dl 要素
   *         items - [名前, 値] の配列。値が空のものは表示しない
   * 【戻り値】なし
   */
  private renderList(list: HTMLElement, items: Array<[string, string]>): void {
    list.replaceChildren(
      ...items
        .filter(([, value]) => value !== '')
        .flatMap(([label, value]) => {
          const term = document.createElement('dt');
          term.textContent = label;
          const description = document.createElement('dd');
          description.textContent = value;
          return [term, description];
        }),
    );
  }
}
