import { flood_depth, flood_depths, FloodBuffer } from '../wasm/pkg/plateau_analyzer.js';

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
 * 【概要】浸水深の計算を4つの方式で実行し、速度と結果の一致を Console に表示する。
 *         A: Wasm を1点ずつ / B: Wasm に配列を一括で渡す / C: 純粋な JS / D: ゼロコピー
 * 【引数】count       - 計算する地点数
 *         waterLevelM - 水面の高さ（楕円体高, m）
 *         memory      - Wasm の線形メモリ（initWasm() の戻り値に含まれる）
 * 【戻り値】なし
 */
export function runFloodDepthBenchmark(
  count: number,
  waterLevelM: number,
  memory: WebAssembly.Memory,
): void {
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

  // D: ゼロコピー（Wasm の線形メモリ上の置き場を、JS から直接読み書きする）
  // 置き場の確保（＝メモリ拡張の可能性がある処理）は、ビューを作るより「前」に済ませておく
  const buffer = new FloodBuffer(count);
  // 地面の高さを置き場に書き込む（準備なので計測しない。実際のアプリでは、データを最初からここへ書く想定）
  new Float64Array(memory.buffer, buffer.grounds_ptr(), count).set(grounds);

  const zeroCopyMs = measureAverageMs(() => {
    buffer.compute(waterLevelM); // 境界をまたぐのは1回。配列のコピーは発生しない
    // 結果を読むビューは「使う直前に作る」（メモリが拡張されていても最新の buffer を参照できる）
    const depthsView = new Float64Array(memory.buffer, buffer.depths_ptr(), count);
    sink += depthsView[0];
  }, RUNS);

    // 【正しさの確認】A と B、B と D の結果を全地点で比べる
  const batchResult = flood_depths(grounds, waterLevelM);
  // flood_depths の呼び出しでメモリが拡張された可能性があるので、ビューはここで作り直す
  const zeroCopyResult = new Float64Array(memory.buffer, buffer.depths_ptr(), count);
  let mismatchesAB = 0;
  let mismatchesBD = 0;
  for (let i = 0; i < count; i++) {
    if (batchResult[i] !== flood_depth(grounds[i], waterLevelM)) mismatchesAB++;
    if (batchResult[i] !== zeroCopyResult[i]) mismatchesBD++;
  }

  // Wasm 側で確保した置き場は、JS のガベージコレクションでは確実には解放されないため、明示的に解放する
  buffer.free();

  console.log(`浸水深ベンチマーク：${count.toLocaleString()} 地点 × ${RUNS} 回の平均`);
  console.table({
    'A: Wasm 1点ずつ': { '1回あたり(ms)': perPointMs.toFixed(2) },
    'B: Wasm 一括': { '1回あたり(ms)': batchMs.toFixed(2) },
    'C: 純粋な JS': { '1回あたり(ms)': pureJsMs.toFixed(2) },
    'D: ゼロコピー': { '1回あたり(ms)': zeroCopyMs.toFixed(2) },
  });
  console.log(
    `不一致 A-B：${mismatchesAB} 件 / B-D：${mismatchesBD} 件（0 件なら正しい）`,
    `(sink=${sink.toFixed(0)})`,
  );
}

/**
 * 【概要】線形メモリの拡張によって、既存の Float64Array ビューが使えなくなる様子を再現する。
 * 【引数】memory - Wasm の線形メモリ
 * 【戻り値】なし
 */
export function demonstrateDetachedView(memory: WebAssembly.Memory): void {
  const small = new FloodBuffer(10);
  const view = new Float64Array(memory.buffer, small.grounds_ptr(), 10);
  console.log(`[落とし穴の再現] 拡張前：view.length = ${view.length}`);

  // 現在の線形メモリ全体より大きい置き場を確保させ、確実にメモリを拡張させる
  // （FloodBuffer は grounds と depths の2本を持つので、確保量は現在のメモリサイズの2倍になる）
  const big = new FloodBuffer(memory.buffer.byteLength / 8);

  // 古い ArrayBuffer は切り離され、それをのぞいていたビューの長さは 0 になる（エラーにはならない！）
  console.log(`[落とし穴の再現] 拡張後：view.length = ${view.length}（古いビューは使えない）`);

  // 対策：ビューを作り直す
  const freshView = new Float64Array(memory.buffer, small.grounds_ptr(), 10);
  console.log(`[落とし穴の再現] 作り直し後：freshView.length = ${freshView.length}`);

  big.free();
  small.free();
}