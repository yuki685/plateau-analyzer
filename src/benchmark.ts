import { flood_depth, flood_depths } from '../wasm/pkg/plateau_analyzer.js';

// 各方式を何回繰り返して平均を取るか（1回だけだと、たまたまの揺れが大きい）
const RUNS = 10;

/**
 * 【概要】処理を複数回実行し、1回あたりの平均実行時間を返す。
 *         最初の1回は、JS エンジンの最適化（JIT コンパイル）などの準備時間を含むため、
 *         計測から除外する（ウォームアップ）。
 * 【引数】task - 計測したい処理
 *         runs - 計測に使う実行回数
 * 【戻り値】1回あたりの平均実行時間（ミリ秒）
 */
function measureAverageMs(task: () => void, runs: number): number {
  task(); // ウォームアップ（計測しない）
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    task();
  }
  return (performance.now() - start) / runs;
}

/**
 * 【概要】浸水深の計算を3つの方式で実行し、速度と結果の一致を Console に表示する。
 *         A: Wasm を1点ずつ呼ぶ / B: Wasm に配列を一括で渡す / C: 純粋な JS で計算
 * 【引数】count       - 計算する地点数
 *         waterLevelM - 水面の高さ（楕円体高, m）
 * 【戻り値】なし
 */
export function runFloodDepthBenchmark(count: number, waterLevelM: number): void {
  // テスト用の地面の高さ（楕円体高 35〜50m の乱数）を、Float64Array で用意する。
  // Float64Array は「f64 がすき間なく並んだメモリ」なので、Rust の &[f64] とそのまま対応する。
  const grounds = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    grounds[i] = 35 + Math.random() * 15;
  }

  // 計算結果を何にも使わないと、JS エンジンが「不要な処理」とみなして省略することがある。
  // それを防ぐため、結果を足し込んで最後に表示する。
  let sink = 0;

  // A: Wasm を1点ずつ呼ぶ（境界を count 回またぐ）
  const perPointMs = measureAverageMs(() => {
    for (let i = 0; i < count; i++) {
      sink += flood_depth(grounds[i], waterLevelM);
    }
  }, RUNS);

  // B: Wasm に配列を一括で渡す（境界は1回だけ。ただし入出力で配列のコピーが2回発生する）
  const batchMs = measureAverageMs(() => {
    const depths = flood_depths(grounds, waterLevelM);
    sink += depths[0];
  }, RUNS);

  // C: 純粋な JS（B と条件をそろえる：結果を新しい配列に書き出し、sink への足し込みは1回だけ）
  const pureJsMs = measureAverageMs(() => {
    const depths = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      depths[i] = Math.max(waterLevelM - grounds[i], 0);
    }
    sink += depths[0];
  }, RUNS);

  // 【正しさの確認】速くても結果が違っていたら意味がないので、A と B の結果を全地点で比べる
  const batchResult = flood_depths(grounds, waterLevelM);
  let mismatches = 0;
  for (let i = 0; i < count; i++) {
    if (batchResult[i] !== flood_depth(grounds[i], waterLevelM)) {
      mismatches++;
    }
  }

  console.log(`浸水深ベンチマーク：${count.toLocaleString()} 地点 × ${RUNS} 回の平均`);
  console.table({
    'A: Wasm 1点ずつ': { '1回あたり(ms)': perPointMs.toFixed(2) },
    'B: Wasm 一括': { '1回あたり(ms)': batchMs.toFixed(2) },
    'C: 純粋な JS': { '1回あたり(ms)': pureJsMs.toFixed(2) },
  });
  console.log(`A と B の結果の不一致：${mismatches} 件（0 件なら正しい）`, `(sink=${sink.toFixed(0)})`);
}