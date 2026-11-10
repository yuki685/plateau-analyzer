import type { BuildingArea } from './plateauCatalog.ts';

// 1つの検索語について、飛び飛びの一致（部分列一致）を許す文字のすき間の上限。
// 大きくしすぎると、無関係な地域まで候補に出てしまう
const MAX_SUBSEQUENCE_GAPS = 3;

/**
 * 【概要】検索のために、文字列の表記ゆれをそろえる。
 *         - NFKC 正規化：全角英数字や半角カナを、標準的な形にそろえる（例：「ｶﾅ」→「カナ」）
 *         - カタカナ → ひらがな：「ケ」「ヶ」などの表記ゆれを吸収する（例：「茅ヶ崎」「茅ケ崎」）
 *         - 連続する空白を1つにまとめる
 * 【引数】text - 元の文字列
 * 【戻り値】正規化した文字列
 */
function normalize(text: string): string {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      // カタカナ（ァ〜ヶ）を、対応するひらがなに変換する（文字コードの差は 0x60）
      .replace(/[ァ-ヶ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60))
      // 「ヶ」「ヵ」は、上の変換で小書きの「ゖ」「ゕ」になるので、読みどおり「け」「か」にそろえる
      .replace(/ゖ/g, 'け')
      .replace(/ゕ/g, 'か')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * 【概要】1つの検索語が、地域の文字列にどれだけよく一致するかを点数にする（小さいほどよく一致）。
 * 【引数】target - 「都道府県名 市区町村名 区名」を正規化した文字列
 *         label  - 「市区町村名 区名」を正規化した文字列
 *         token  - 正規化した検索語（空白で区切られた1語）
 * 【戻り値】点数。一致しない場合は null
 *          0：地域名の先頭と一致 / 1：どこかに連続して含まれる / 10＋すき間：飛び飛びに含まれる
 */
function scoreToken(target: string, label: string, token: string): number | null {
  if (label.startsWith(token)) return 0;
  if (target.includes(token)) return 1;

  // 部分列一致：検索語の文字が、順番どおりに飛び飛びで含まれているか（例：「千田」→「千代田区」）
  let position = -1;
  let gaps = 0;
  for (const char of token) {
    const next = target.indexOf(char, position + 1);
    if (next < 0) return null;
    if (position >= 0) gaps += next - position - 1;
    position = next;
  }
  return gaps <= MAX_SUBSEQUENCE_GAPS ? 10 + gaps : null;
}

/**
 * 【概要】地域の一覧を、あいまい検索する。
 *         空白で区切った複数の語は、すべて含まれる地域だけを候補にする（例：「大阪 中央」→ 大阪市 中央区）。
 * 【引数】areas - 検索対象の地域の一覧
 *         query - 入力された検索語
 *         limit - 返す候補の最大数
 * 【戻り値】よく一致する順に並べた地域の配列（検索語が空なら空配列）
 */
export function searchAreas(areas: BuildingArea[], query: string, limit = 8): BuildingArea[] {
  const tokens = normalize(query).split(' ').filter((token) => token.length > 0);
  if (tokens.length === 0) return [];

  const results: Array<{ area: BuildingArea; score: number }> = [];
  for (const area of areas) {
    const label = normalize(area.label);
    const target = normalize(`${area.prefecture} ${area.label}`);

    let score = 0;
    let matched = true;
    for (const token of tokens) {
      const tokenScore = scoreToken(target, label, token);
      if (tokenScore === null) {
        matched = false;
        break;
      }
      score += tokenScore;
    }
    // 点数が同じなら、名前の短い（＝より的確な）地域を先にする
    if (matched) results.push({ area, score: score + target.length * 0.01 });
  }

  results.sort((a, b) => a.score - b.score);
  return results.slice(0, limit).map((result) => result.area);
}
