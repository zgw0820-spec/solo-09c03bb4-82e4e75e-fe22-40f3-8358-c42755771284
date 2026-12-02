"""E2E 辅助脚本：在回算页首次取到第 1 轮权重并演练保存失败之后，
给平台补齐两站上报并封轮，使平台当前轮从 1 换到 2；
随后导出第 2 轮起始权重（JSON），供浏览器下载的预测 CSV 交叉比对。

用法：
    python tests/e2e/advance_round.py --base-url http://127.0.0.1:8123 \
        --repo /workspace --out /tmp/bc-e2e/out
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path


def http_json(url: str, method: str = "GET") -> tuple[int, dict, bytes, dict]:
    req = urllib.request.Request(url, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read()
            return resp.status, json.loads(body.decode()), body, dict(resp.headers)
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            return exc.code, json.loads(body.decode()), body, dict(exc.headers)
        except Exception:
            return exc.code, {}, body, dict(exc.headers)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://127.0.0.1:8123")
    ap.add_argument("--repo", default=str(Path(__file__).resolve().parents[2]))
    ap.add_argument("--out", required=True)
    ap.add_argument("--python", default=sys.executable)
    args = ap.parse_args()

    repo = Path(args.repo)
    out = Path(args.out)
    lw_dir = out / "station_local_weights"
    lw_dir.mkdir(parents=True, exist_ok=True)

    # 1) 用项目自带站端客户端对 PS-01/PS-02 样例做本地训练并上报（样本不出站）
    for sid in ("PS-01", "PS-02"):
        cmd = [
            args.python,
            str(repo / "examples" / "station_client.py"),
            "--base-url", args.base_url,
            "--station", sid,
            "--data", str(repo / "examples" / "data" / f"{sid}_inspection.csv"),
            "--revision", "1",
            "--out", str(lw_dir),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        print(f"[advance] {sid} rc={proc.returncode}")
        print(proc.stdout.strip()[-600:])
        if proc.returncode != 0:
            print(proc.stderr[-2000:])
            return 1

    # 2) 封轮发布 → 平台进入第 2 轮
    status, body, _, _ = http_json(f"{args.base_url}/api/rounds/current/publish",
                                   method="POST")
    print(f"[advance] publish HTTP {status}: "
          f"sealed={body.get('sealed_round')} new={body.get('new_round')}")
    if status != 200:
        print(json.dumps(body, ensure_ascii=False)[:1000])
        return 1

    # 3) 下载新轮权重并导出 JSON（用 app.model 严格解析）
    sys.path.insert(0, str(repo))
    from app.model import parse_weights  # noqa: E402

    with urllib.request.urlopen(f"{args.base_url}/api/rounds/current/weights",
                                timeout=30) as resp:
        blob = resp.read()
        round_no = resp.headers.get("X-Round-No")
    w = parse_weights(blob)
    payload = {
        "roundNo": int(round_no),
        "structure": "vib-linreg-v1",
        "W": w.W.tolist(),
        "b": float(w.b),
        "publish": {
            "sealed_round": body["sealed_round"],
            "new_round": body["new_round"],
            "total_samples": body["summary"]["total_samples"],
        },
    }
    out.mkdir(parents=True, exist_ok=True)
    (out / "round2_weights.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[advance] 当前轮 = {payload['roundNo']}，权重已写 {out/'round2_weights.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
