"""站端回算页（/backcalc）的后端/交付面测试。

- 页面与 JS 资产由同一个 FastAPI 服务提供（随 Docker Compose 启动）；
- 联训主页有回算入口；
- 若环境中有 Node，则把 tests/js/backcalc.test.mjs（16 项核心逻辑测试，
  含真实 NumPy 夹具交叉核对、保存失败/重试/刷新续算）纳入 pytest 流程。
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

from app.main import create_app  # noqa: E402


@pytest.fixture()
def client(tmp_path):
    app = create_app(db_path=tmp_path / "fed.db",
                     weights_dir=tmp_path / "weights")
    with TestClient(app) as c:
        yield c


def test_backcalc_page_served_at_route(client):
    resp = client.get("/backcalc")
    assert resp.status_code == 200
    assert "text/html" in resp.headers["content-type"]
    html = resp.text
    assert "站端回算入口" in html
    assert 'src="/backcalc.js"' in html
    # 关键业务文案/控件都在（静态 HTML 中）
    for marker in ("选择 CSV 文件", "下载预测 CSV",
                   "faultBatch", "IndexedDB", "平台当前轮",
                   "重开网页后从这里续算"):
        assert marker in html, marker


def test_backcalc_js_asset_served_as_javascript(client):
    resp = client.get("/backcalc.js")
    assert resp.status_code == 200
    ctype = resp.headers["content-type"]
    assert "javascript" in ctype or "ecmascript" in ctype, ctype
    js = resp.text
    for marker in ("export function parseInspectionCsv",
                   "export async function parseNpz",
                   "export class IdbStore",
                   "export async function runBatches",
                   "重选原文件续算",
                   "同名文件内容不一致",
                   "/api/rounds/current/weights"):
        assert marker in js, marker


def test_main_page_has_backcalc_entry(client):
    resp = client.get("/")
    assert resp.status_code == 200
    assert 'href="/backcalc"' in resp.text
    assert "站端回算" in resp.text


def test_backcalc_page_does_not_require_new_backend_api(client):
    """回算页复用既有权重下发接口；该接口仍带 X-Round-No。"""
    resp = client.get("/api/rounds/current/weights")
    assert resp.status_code == 200
    assert resp.headers["x-round-no"] == "1"
    assert resp.content[:2] == b"PK"  # npz 即 ZIP


@pytest.mark.skipif(shutil.which("node") is None, reason="环境无 Node.js")
def test_node_backcalc_logic_suite():
    node = shutil.which("node")
    proc = subprocess.run(
        [node, "--test", str(REPO / "tests" / "js" / "backcalc.test.mjs")],
        cwd=str(REPO), capture_output=True, text=True, timeout=180,
    )
    assert proc.returncode == 0, (
        f"Node 测试失败:\nSTDOUT:\n{proc.stdout[-4000:]}\nSTDERR:\n{proc.stderr[-4000:]}"
    )
    assert "# fail 0" in proc.stdout
    assert "# pass 16" in proc.stdout
