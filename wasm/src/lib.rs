//! plateau_analyzer: PLATEAU 3D 都市モデルの解析ロジック（Wasm として JS から呼び出す）。
//!
//! 【高さの基準について（全関数共通の仕様）】
//! このクレートが受け取る高さは、すべて「楕円体高（WGS84 楕円体からの高さ, m）」とする。
//! CesiumJS の座標、PLATEAU-Terrain、PLATEAU 3D Tiles はいずれも楕円体高なので、そのまま渡せる。
//! ハザードマップ等の「標高（平均海面からの高さ）」を使う場合は、JS 側でジオイド高を足して
//! 楕円体高に変換してから渡すこと（東京付近ではジオイド高は約 +37m）。

use wasm_bindgen::prelude::*;

/// 【概要】ある地点の浸水深（地面から水面までの深さ）を計算する。
/// 【引数】
///   - ground_height_m: 地面の高さ（楕円体高, m）
///   - water_level_m  : 水面の高さ（楕円体高, m）
/// 【戻り値】浸水深（m）。水面が地面より低い（浸水していない）場合は 0.0。
///
/// #[wasm_bindgen] を付けると、wasm-pack がこの関数を JS から呼べるように
/// 「糊コード」と TypeScript の型定義（.d.ts）を自動生成する。
/// f64 は JS の number と同じ 64bit 浮動小数点なので、変換なしでそのまま受け渡しできる。
#[wasm_bindgen]
pub fn flood_depth(ground_height_m: f64, water_level_m: f64) -> f64 {
    // 水面 − 地面 がマイナス（＝水面が地面より下）なら、浸水していないので 0 に切り上げる
    (water_level_m - ground_height_m).max(0.0)
}

/// 【概要】複数地点の浸水深を一括で計算する（配列版）。
/// 【引数】
///   - ground_heights_m: 各地点の地面の高さ（楕円体高, m）の配列
///   - water_level_m   : 水面の高さ（楕円体高, m）。全地点で共通
/// 【戻り値】各地点の浸水深（m）の配列。入力と同じ順番・同じ長さ。
///
/// 【JS ⇔ Wasm のメモリの動き（重要）】
/// 1. 引数 &[f64]：JS の Float64Array の中身が、Wasm の線形メモリへ「コピー」される。
///    （糊コードが Wasm 側にメモリを確保 → 書き込み → 先頭の位置（ポインタ）と長さを Rust に渡す）
/// 2. Rust は、線形メモリ上のデータをスライス（&[f64]）として直接読む。
/// 3. 戻り値 Vec<f64>：結果は線形メモリ上に作られ、糊コードが新しい Float64Array へ「コピー」したあと、
///    Wasm 側のメモリを解放する。
/// → 「入りで1回・出で1回」のコピーが発生するが、境界をまたぐのは1回だけで済む。
#[wasm_bindgen]
pub fn flood_depths(ground_heights_m: &[f64], water_level_m: f64) -> Vec<f64> {
    ground_heights_m
        .iter()
        // 1点版と同じロジックを使い回す（計算方法が二重管理にならないようにする）
        .map(|&ground| flood_depth(ground, water_level_m))
        // 結果を Vec<f64>（Rust の可変長配列）に集める
        .collect()
}

// ----------------------------------------------------------------------------
// 単体テスト（cargo test で実行。Wasm にはコンパイルされない）
// ----------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    /// 【概要】水面が地面より高いとき、差がそのまま浸水深になることを確認する。
    #[test]
    fn returns_depth_when_submerged() {
        // 地面 40.0m・水面 42.5m → 2.5m 浸水
        assert_eq!(flood_depth(40.0, 42.5), 2.5);
    }

    /// 【概要】水面が地面より低いとき、浸水深が 0 になる（マイナスにならない）ことを確認する。
    #[test]
    fn returns_zero_when_dry() {
        assert_eq!(flood_depth(40.0, 38.0), 0.0);
    }

    /// 【概要】水面と地面が同じ高さのとき、浸水深が 0 になることを確認する（境界値）。
    #[test]
    fn returns_zero_at_boundary() {
        assert_eq!(flood_depth(40.0, 40.0), 0.0);
    }

        /// 【概要】配列版の結果が、1点版を各要素に適用した結果と一致することを確認する。
    #[test]
    fn batch_matches_single() {
        let grounds = [40.0, 41.0, 42.0];
        // 水面 41.5m → 40.0m地点は1.5m、41.0m地点は0.5m、42.0m地点は浸水なし
        assert_eq!(flood_depths(&grounds, 41.5), vec![1.5, 0.5, 0.0]);
    }

    /// 【概要】空の配列を渡したとき、空の配列が返る（エラーにならない）ことを確認する。
    #[test]
    fn batch_returns_empty_for_empty_input() {
        assert!(flood_depths(&[], 41.5).is_empty());
    }
}