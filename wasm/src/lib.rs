//! plateau_analyzer: PLATEAU 3D 都市モデルの解析ロジック（Wasm として JS から呼び出す）。
//!
//! 【高さの基準について（全関数共通の仕様）】
//! 高さを2つ以上受け取る関数では、それらがすべて「同じ高さ基準」であること。
//!   - 標高（平均海面からの高さ）どうし：例）PLATEAU 建物属性 _zmin と、ハザードマップの水位
//!   - 楕円体高（WGS84 楕円体からの高さ）どうし：例）CesiumJS の地形の高さと、ジオイド高で変換した水位
//! このクレートは引き算と比較しか行わないため、どちらの基準でも正しく動く。
//! 基準をそろえる（必要ならジオイド高で変換する）のは、呼び出し側（JS）の責任とする。
//! ※ 基準を混ぜると、東京付近では約 37m（ジオイド高）ずれた結果になる。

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

/// 【概要】浸水深計算用の「置き場」。地面の高さと浸水深の配列を、Wasm の線形メモリ上に保持する。
///         JS は grounds_ptr / depths_ptr でメモリ上の位置を受け取り、Float64Array のビューで
///         直接読み書きする（＝呼び出しごとの配列コピーが発生しない「ゼロコピー」）。
///
/// 【注意】grounds / depths の Vec は、生成後に長さを変えてはならない。
///         長さが変わると Vec がメモリ上で引っ越し、JS に渡したポインタが古い場所を指してしまう。
#[wasm_bindgen]
pub struct FloodBuffer {
    grounds: Vec<f64>,
    depths: Vec<f64>,
}

#[wasm_bindgen]
impl FloodBuffer {
    /// 【概要】指定した地点数ぶんの置き場を確保する（中身はすべて 0.0 で初期化）。
    /// 【引数】len - 地点数
    /// 【戻り値】FloodBuffer（JS 側では new FloodBuffer(len) で生成する）
    ///
    /// ※ ここで Wasm のメモリ確保が起きるため、線形メモリが拡張される可能性がある。
    ///   → この呼び出しの前に作った JS 側のビューは、使えなくなっているかもしれない。
    #[wasm_bindgen(constructor)]
    pub fn new(len: usize) -> FloodBuffer {
        FloodBuffer {
            grounds: vec![0.0; len],
            depths: vec![0.0; len],
        }
    }

    /// 【概要】地点数を返す。
    /// 【戻り値】地点数
    pub fn len(&self) -> usize {
        self.grounds.len()
    }

    /// 【概要】地面の高さ配列の先頭位置（線形メモリ上のバイト位置）を返す。
    /// 【戻り値】ポインタ（JS からは number に見える）。JS はここに地面の高さを書き込む。
    pub fn grounds_ptr(&mut self) -> *mut f64 {
        self.grounds.as_mut_ptr()
    }

    /// 【概要】浸水深配列の先頭位置（線形メモリ上のバイト位置）を返す。
    /// 【戻り値】ポインタ（JS からは number に見える）。JS は compute の後にここから結果を読む。
    pub fn depths_ptr(&self) -> *const f64 {
        self.depths.as_ptr()
    }

    /// 【概要】置き場にある地面の高さから、全地点の浸水深を計算して depths に書き込む。
    ///         新しいメモリ確保は行わないので、この呼び出しで線形メモリが拡張されることはない。
    /// 【引数】water_level_m - 水面の高さ（楕円体高, m）
    /// 【戻り値】なし（結果は depths に入る）
    pub fn compute(&mut self, water_level_m: f64) {
        // zip で「浸水深の書き込み先」と「地面の高さ」を1組ずつ取り出して計算する
        for (depth, &ground) in self.depths.iter_mut().zip(self.grounds.iter()) {
            *depth = flood_depth(ground, water_level_m);
        }
    }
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

    /// 【概要】FloodBuffer.compute の結果が、配列版 flood_depths と一致することを確認する。
    #[test]
    fn buffer_compute_matches_batch() {
        let mut buffer = FloodBuffer::new(3);
        // テストは同じファイル内にあるので、非公開のフィールドにも直接アクセスできる
        buffer.grounds.copy_from_slice(&[40.0, 41.0, 42.0]);
        buffer.compute(41.5);
        assert_eq!(buffer.depths, flood_depths(&[40.0, 41.0, 42.0], 41.5));
    }
}