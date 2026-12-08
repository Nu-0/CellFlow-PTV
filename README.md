# マイクロ流路 蛍光細胞トラッキング・流速解析

Fluorescent cell tracking and flow-velocity analysis for microfluidic channel videos (particle tracking velocimetry).

マイクロ流路を流れる蛍光染色細胞を動画から1個ずつ追跡し、流路軸方向の流速・その時間変動・流れの向き（順流 / 逆流 / 横断 / 静止）を求めるツールです。

- **Python 版**（`python/`）：動画 → 軌跡 CSV・方向別の図・注釈付き動画。Excel のグラフも作成できます。
- **Web 版**（`docs/`）：ブラウザで動画を選ぶだけで同じ解析を実行し、流速グラフ・全トラックの表・追跡の様子（動画への重ね描き）を対話的に確認できます。動画はブラウザの外に送信されません。

## 測定の原理

1. **流路 ROI の検出**：緑チャンネルの行方向の明るさから流路の範囲を自動で決定。
2. **背景除去**：±75 フレームのローリング中央値を背景とし、背景差分で動いている細胞を抽出。静止細胞は輝度閾値で検出。
3. **モーションブラーの統合**：高速の細胞は露光中に線状に写るため、横方向のモルフォロジー・クロージングで1個にまとめ、輝度重み付き重心を位置とする。
4. **リンキング**：等速運動で次の位置を予測し、ハンガリアン法で全体コスト最小の対応付け。新しく現れた細胞は「静止 / 線の長さから推定した速度で左右どちらかへ移動 / 低速でランダム」の3仮説で次フレームの相手を探す。
5. **後処理**：等速外挿によるギャップ補間（最大 6 フレーム）、静止トラックの断片統合、付着細胞の剥離検出。
6. **流速と分類**：流路の傾きを長いトラックから推定し、流路軸方向の変位 ÷ 追跡時間を平均流速とする（下流 = +）。軸からの角度 ±45° で順流 / 逆流 / 横断に分類。

### 前提と限界

- 細胞が流れに追従していると仮定（壁際で転がる細胞は流れより遅い）。
- 2 次元投影のため深さ方向の位置は不明。中央値に加えて P90 を流路中央付近の流速の目安として示す。
- 非常に速い時間帯は細胞像が薄く長くなり検出が減るため、流速が過小評価されることがある。
- 出力は px 単位。実寸は µm/px（倍率とカメラ画素サイズ）を掛けて換算。
- 手動追跡などの正解データとの定量的な精度検証は未実施。

## Python 版

```bash
pip install -r requirements.txt        # 注釈付き動画の書き出しには ffmpeg も必要
python python/cell_tracking.py input.mp4 out/      # .avi も可（OpenCV が読める形式）
python python/make_distance_time_xlsx.py out/     # 時間–移動距離グラフ（Excel）
python python/make_flow_velocity_xlsx.py out/     # 流速の時間変動と速度別代表トラック（Excel）
```

出力（`out/`）：

| ファイル | 内容 |
|---|---|
| `trajectories.csv` | フレームごとの位置・速度・方向ラベル |
| `track_summary.csv` | トラックごとの方向・角度・平均流速など |
| `direction_counts.csv` | 方向別の集計 |
| `direction_timeseries.csv` | 1 秒ごとの方向別トラック数と流速中央値 |
| `trajectories_by_direction.png` | 方向別の軌跡・速度分布・時系列の図 |
| `tracked_overlay.mp4` | 追跡結果を重ねた動画 |

主なパラメータは `cell_tracking.py` 冒頭（閾値・最小面積・流れ尾の係数 `K_STREAK` など）で変更できます。

## Web 版

`docs/` をそのまま静的サイトとして配信すれば動きます。

- **GitHub Pages**：リポジトリの Settings → Pages → Branch を `main`、フォルダを `/docs` に設定。
- **ローカル**：`cd docs && python -m http.server 8000` で `http://localhost:8000` を開く（Web Worker を使うため `file://` で直接開くと動きません）。

対応形式は MP4 / MOV（H.264・H.265・VP9・AV1）と AVI（MJPEG・非圧縮 8/16/24/32 bit・Y800・H.264）。WebCodecs を使うため Chrome または Edge を推奨します。AVI はブラウザで再生できないため、「追跡の様子」は解析時に保存した流路部分の画像で表示します。XVID / DivX などの AVI は `ffmpeg -i in.avi -c:v libx264 out.mp4` で変換するか、Python 版を使ってください。1440×1024・60 秒の動画で解析は約 45 秒です。

`docs/data.json`（Web 版の解析結果）と `docs/sample.mp4`（元動画）を置くと、開いたときにその結果がデモとして表示されます。研究データを含むためリポジトリには同梱していません。公開してよいか確認のうえで追加してください。

Python 版と Web 版は同じ手順を実装しており、同じ動画で順流・逆流・静止のトラック数と流速分布がほぼ一致することを確認しています。

## ファイル構成

```
python/
  cell_tracking.py               解析本体（動画 → CSV・図・注釈付き動画）
  make_distance_time_xlsx.py     時間–移動距離グラフの Excel
  make_flow_velocity_xlsx.py     流速の時間変動・速度別代表トラックの Excel
docs/
  index.html                     Web 版の画面
  worker.js                      Web 版の解析処理（cell_tracking.py の JavaScript 移植、MP4 / AVI の読み込みを含む）
  mp4box.all.min.js              MP4 デマルチプレクサ（mp4box.js 0.5.3, BSD-3-Clause）
  mp4box.LICENSE                 mp4box.js のライセンス
```

## ライセンス

未定（研究室で決定後に `LICENSE` を追加してください）。同梱の mp4box.js は BSD-3-Clause ライセンスです（`docs/mp4box.LICENSE`）。
