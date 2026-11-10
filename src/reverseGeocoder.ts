// 国土地理院の逆ジオコーダ API（緯度・経度 → 市区町村コード）
const GSI_REVERSE_GEOCODER_URL = 'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress';

// 問い合わせ結果のキャッシュ（キー：約100m 単位に丸めた緯度経度、値：市区町村コード）。
// カメラを少し動かしただけで同じ場所を何度も問い合わせないようにし、API への負荷を減らす
const cache = new Map<string, string | null>();

/**
 * 【概要】緯度・経度から、その地点の市区町村コード（5桁）を調べる。
 *         政令指定都市では区のコード（例：札幌市東区 → 01103）が返る。
 * 【引数】lat - 緯度（度）
 *         lon - 経度（度）
 * 【戻り値】市区町村コード。該当がない場合（海外など）は null（Promise）
 */
export async function lookupMunicipalityCode(lat: number, lon: number): Promise<string | null> {
  // 小数点以下3桁（緯度で約100m）に丸めて、キャッシュのキーにする
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const response = await fetch(`${GSI_REVERSE_GEOCODER_URL}?lat=${lat}&lon=${lon}`);
  if (!response.ok) {
    throw new Error(`逆ジオコーダの呼び出しに失敗しました（HTTP ${response.status}）`);
  }
  // 応答の例：{"results":{"muniCd":"13101","lv01Nm":"丸の内一丁目"}}
  // 該当がない場合に results が欠けることも考えて、? で安全にたどる
  const body = (await response.json()) as { results?: { muniCd?: string } };
  const code = body.results?.muniCd ?? null;

  cache.set(key, code);
  return code;
}