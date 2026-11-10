// PLATEAU のデータカタログ API（全国の配信データの目録。約 3MB の JSON）
const CATALOG_URL = 'https://api.plateauview.mlit.go.jp/datacatalog/plateau-datasets';

/**
 * カタログ API が返すデータの1件分（このアプリで使う項目だけを定義する）。
 * 外部 API の応答なので、実際の内容がこの型どおりである保証はない点に注意する。
 */
interface CatalogDataset {
  id: string; // 例：13101_bldg_lod1
  pref: string; // 都道府県名
  city: string; // 市区町村名
  ward: string | null; // 政令指定都市の区名（それ以外は null）
  city_code: string; // 市区町村コード（例：13101）
  ward_code: string | null; // 政令指定都市の区のコード（それ以外は null）
  type_en: string; // データの種類（bldg：建築物、tran：道路 など）
  lod: string; // 詳細度（"1"〜"4"）
  url: string; // 3D Tiles の目次ファイル（tileset.json）の URL
}

/**
 * 【概要】建物データを読み込める1地域の情報。
 */
export interface BuildingArea {
  id: string; // カタログ上の ID（例：13101_bldg_lod1）
  code: string; // 市区町村コード（政令指定都市は区のコード）。逆ジオコーダの結果と照らし合わせる
  prefecture: string; // 都道府県名（選択肢のグループ分けに使う）
  label: string; // 表示名（例：札幌市 中央区）
  url: string; // tileset.json の URL
}

/**
 * 【概要】データカタログ API から、建物（LOD1）を読み込める全国の地域の一覧を取得する。
 *         年度ごとのデータではなく、常に最新版を指す latest_datasets を使う。
 * 【引数】なし
 * 【戻り値】地域の一覧（ID 順 ＝ 都道府県コード順）（Promise）
 */
export async function fetchBuildingAreas(): Promise<BuildingArea[]> {
  const response = await fetch(CATALOG_URL);
  if (!response.ok) {
    throw new Error(`データカタログの取得に失敗しました（HTTP ${response.status}）`);
  }
  const catalog = (await response.json()) as { latest_datasets: CatalogDataset[] };

  return (
    catalog.latest_datasets
      // 建物（bldg）のうち、最も軽い LOD1（箱型）だけを使う。全国どこでも LOD1 は整備されている
      .filter((dataset) => dataset.type_en === 'bldg' && dataset.lod === '1')
      .map((dataset) => ({
        id: dataset.id,
        // ID の先頭5桁でもコードはわかるが、ID の後ろに "_no_texture" が付く例外もあるので、専用の項目を使う
        code: dataset.ward_code ?? dataset.city_code,
        prefecture: dataset.pref,
        label: dataset.ward ? `${dataset.city} ${dataset.ward}` : dataset.city,
        url: dataset.url,
      }))
      // ID の先頭は市区町村コード（先頭2桁が都道府県コード）なので、ID 順に並べると北から順になる
      .sort((a, b) => a.id.localeCompare(b.id))
  );
}