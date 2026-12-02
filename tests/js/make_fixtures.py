"""为 app/static/backcalc.js 的 Node 测试生成跨运行时比对夹具。

产物（tests/js/fixtures/）：
- round1_initial.npz       平台第 1 轮初始权重（np.savez，STORED，与服务端一致）
- round1_compressed.npz     同权重的 np.savez_compressed（DEFLATE，测 JS 解压兜底）
- ps01_round1_expected.json PS-01 样例 CSV 的字节哈希、逐行特征与初始权重预测值

重新生成：
    /tmp/fed-venv/bin/python tests/js/make_fixtures.py
（或任意装有 numpy 的 Python 环境，并能 import app.model）
"""

from __future__ import annotations

import csv
import hashlib
import json
import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

import numpy as np  # noqa: E402

from app.model import initial_weights  # noqa: E402

FEATURE_NAMES = ["vibration_rms", "vibration_peak", "rpm", "bearing_temp"]
FIX = Path(__file__).resolve().parent / "fixtures"
SAMPLE = REPO / "examples" / "data" / "PS-01_inspection.csv"


def main() -> int:
    FIX.mkdir(parents=True, exist_ok=True)
    w0 = initial_weights()

    (FIX / "round1_initial.npz").write_bytes(w0.to_npz_bytes())

    buf = __import__("io").BytesIO()
    np.savez_compressed(
        buf,
        structure=np.array("vib-linreg-v1"),
        W=w0.W.astype(np.float64),
        b=np.array(float(w0.b), dtype=np.float64),
    )
    (FIX / "round1_compressed.npz").write_bytes(buf.getvalue())

    raw = SAMPLE.read_bytes()
    # 复制一份 CSV 到夹具目录，使 Node 测试不依赖 .gitignore 忽略的 examples/data
    shutil.copyfile(SAMPLE, FIX / "PS-01_inspection.csv")
    with SAMPLE.open(encoding="utf-8") as fh:
        reader = csv.DictReader(fh)
        rows = []
        for i, r in enumerate(reader, start=2):  # 含表头的物理行号
            x = [float(r[k]) for k in FEATURE_NAMES]
            pred = float(w0.W @ np.asarray(x, dtype=np.float64) + w0.b)
            rows.append({"lineNo": i, "x": x, "pred": pred})

    expected = {
        "sourceFile": SAMPLE.name,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "rowCount": len(rows),
        "roundNo": 1,
        "structure": "vib-linreg-v1",
        "W": [float(v) for v in w0.W],
        "b": float(w0.b),
        "rows": rows,
    }
    (FIX / "ps01_round1_expected.json").write_text(
        json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"fixtures written to {FIX}: {len(rows)} rows, "
          f"sha256={expected['sha256'][:16]}…")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
