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
}