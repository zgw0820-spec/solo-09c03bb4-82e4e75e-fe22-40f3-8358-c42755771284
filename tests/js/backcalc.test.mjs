/*
 * 站端回算页核心逻辑的 Node 测试（零依赖，node --test）。
 *
 * 夹具由 tests/js/make_fixtures.py 用 app.model.initial_weights() 与
 * examples/data/PS-01_inspection.csv 生成，因此 NPZ 解析与预测数值是
 * 跨运行时（Python/NumPy ↔ 浏览器 JS）独立核对的。
 *
 * 运行：node --test tests/js/
 * 或：  pytest tests/test_backcalc_page.py（会自动调用本套件）
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import http from "node:http";
import { test, describe } from "node:test";

import {
  FEATURES,
  BATCH_SIZE,
  parseCsvRecords,
  parseInspectionCsv,
  sha256Hex,
  parseNpy,
  parseNpz,
  fetchCurrentWeights,
  predictRow,
  buildPredictionCsv,
  outputFileName,
  MemoryStore,
  FaultStore,
  createSession,
  flattenPreds,
  runBatches,
} from "../../app/static/backcalc.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const FIX = path.join(HERE, "fixtures");
const SAMPLE_CSV = path.join(FIX, "PS-01_inspection.csv");

const expected = JSON.parse(
  await readFile(path.join(FIX, "ps01_round1_expected.json"), "utf8"),
);
const sampleText = await readFile(SAMPLE_CSV, "utf8");
const sampleBytes = new Uint8Array(await readFile(SAMPLE_CSV));

// ---------------------------------------------------------------------------
describe("CSV 解析", () => {
  test("真实样例：表头五列、120 行、四项特征数值正确", () => {
    const parsed = parseInspectionCsv(sampleText);
    assert.equal(parsed.errors.length, 0, parsed.errors.join("; "));
    assert.equal(parsed.rows.length, expected.rowCount);
    assert.deepEqual(parsed.featureHeaders, FEATURES);
    assert.equal(parsed.headers[4], "y_next"); // 样例同格式，y_next 存在但被忽略
    const first = parsed.rows[0];
    assert.deepEqual(first.featureCells, [
      "2.768436", "6.635745", "1470.249309", "58.459845",
    ]);
    assert.ok(Math.abs(first.x[0] - 2.768436) < 1e-12);
    assert.equal(first.lineNo, 2); // 表头占第 1 行
  });

  test("SHA-256 与 Python 夹具一致（文件身份可信）", async () => {
    const sha = await sha256Hex(sampleBytes);
    assert.equal(sha, expected.sha256);
  });

  test("支持 BOM、CRLF、引号内逗号与引号转义（引号内容放在额外列）", () => {
    const csv = "﻿vibration_rms,vibration_peak,rpm,bearing_temp,note\r\n" +
      "1.0,2.5,1480,60.0,\"a,b\"\r\n" +
      "2.0,3.5,1500,61.5,\"he said \"\"hi\"\"\"\r\n";
    const parsed = parseInspectionCsv(csv);
    assert.equal(parsed.errors.length, 0, parsed.errors.join("; "));
    assert.equal(parsed.rows.length, 2);
    assert.deepEqual(parsed.rows[0].featureCells, ["1.0", "2.5", "1480", "60.0"]);
    assert.equal(parsed.rows[0].cells[4], "a,b"); // 引号内逗号不切列
    assert.equal(parsed.rows[1].cells[4], 'he said "hi"'); // 双引号转义
    const records = parseCsvRecords("a,b\n1,2\n");
    assert.equal(records.length, 2);
    assert.deepEqual(records[1].cells, ["1", "2"]);
  });

  test("缺列与非数值行给出可读错误且不产出可用行", () => {
    const bad = "vibration_rms,vibration_peak,rpm\n" +
      "1,2,1480\n" +
      "x,2,1480\n";
    const parsed = parseInspectionCsv(bad);
    assert.ok(parsed.errors.some((e) => e.includes("bearing_temp")));
    assert.ok(parsed.errors.some((e) => e.includes("第 3 行")));
    assert.ok(parsed.errors.some((e) => e.includes("vibration_rms")));
  });

  test("空文件报错", () => {
    assert.match(parseInspectionCsv("").errors[0], /空/);
  });
});

// ---------------------------------------------------------------------------
describe("NPZ 权重解析（对 Python/NumPy 生成的真实文件）", () => {
  test("STORED npz（平台 model.npz 的写出方式）解析出结构/W/b", async () => {
    const buf = await readFile(path.join(FIX, "round1_initial.npz"));
    const w = await parseNpz(new Uint8Array(buf));
    assert.equal(w.structure, expected.structure);
    assert.deepEqual(w.W.length, 4);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs(w.W[i] - expected.W[i]) < 1e-15, `W[${i}]`);
    }
    assert.ok(Math.abs(w.b - expected.b) < 1e-15);
  });

  test("DEFLATE 压缩 npz 走 DecompressionStream 兜底且数值一致", async () => {
    const buf = await readFile(path.join(FIX, "round1_compressed.npz"));
    const w = await parseNpz(new Uint8Array(buf));
    assert.equal(w.structure, "vib-linreg-v1");
    assert.ok(Math.abs(w.W[0] - expected.W[0]) < 1e-15);
    assert.ok(Math.abs(w.b - expected.b) < 1e-15);
  });

  test("坏 NPY 魔数报错", async () => {
    assert.throws(
      () => parseNpy(Buffer.from([0x00, 0x00, 0x00, 0x00])),
      /NPY 魔数/,
    );
  });

  test("fetchCurrentWeights 从本地 HTTP 取 npz 并读 X-Round-No", async () => {
    const npz = await readFile(path.join(FIX, "round1_initial.npz"));
    const server = http.createServer((req, res) => {
      assert.equal(req.url, "/api/rounds/current/weights");
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "X-Round-No": "1",
      });
      res.end(npz);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const w = await fetchCurrentWeights({
        baseUrl: `http://127.0.0.1:${port}`,
      });
      assert.equal(w.roundNo, 1);
      assert.equal(w.structure, "vib-linreg-v1");
      assert.ok(Math.abs(w.b - expected.b) < 1e-15);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
describe("预测与输出 CSV", () => {
  test("120 行预测与 Python numpy 独立复算一致（rtol 1e-9）", () => {
    const parsed = parseInspectionCsv(sampleText);
    for (const row of expected.rows) {
      const jsY = predictRow(row.x, expected.W, expected.b);
      assert.ok(Math.abs(jsY - row.pred) <= 1e-9 * Math.max(1, Math.abs(row.pred)),
        `line ${row.lineNo}: js=${jsY} py=${row.pred}`);
    }
    assert.equal(parsed.rows.length, expected.rowCount);
  });

  test("buildPredictionCsv 保持原行序、回显四特征、预测 6 位小数", () => {
    const parsed = parseInspectionCsv(sampleText);
    const preds = expected.rows.map((r) => predictRow(r.x, expected.W, expected.b));
    const csv = buildPredictionCsv({
      featureCells: parsed.rows.map((r) => r.featureCells),
      preds,
    });
    const lines = csv.split(/\r\n/).filter(Boolean);
    assert.equal(lines.length, 121); // 表头 + 120 行
    assert.equal(lines[0], "row_index,vibration_rms,vibration_peak,rpm,bearing_temp,predicted_y_next");
    const first = lines[1].split(",");
    assert.equal(first[0], "1");
    assert.equal(first[1], "2.768436");
    assert.equal(first[5], expected.rows[0].pred.toFixed(6));
    const last = lines[120].split(",");
    assert.equal(last[0], "120");
    assert.equal(last[5], expected.rows[119].pred.toFixed(6));
    assert.equal(outputFileName("PS-01_inspection.csv", 1),
      "PS-01_inspection_backcalc_round1.csv");
  });
});

// ---------------------------------------------------------------------------
describe("分批引擎 + 存储（含保存失败/重试/刷新续算/暂停）", () => {
  function setupSession(store) {
    const parsed = parseInspectionCsv(sampleText);
    const weights = {
      roundNo: 1, structure: "vib-linreg-v1",
      W: expected.W, b: expected.b,
    };
    const session = createSession({
      id: expected.sha256,
      fileName: "PS-01_inspection.csv",
      fileSize: sampleBytes.length,
      parsed,
      weights,
      batchSize: BATCH_SIZE,
    });
    return { parsed, session };
  }

  test("顺利路径：5 批（25*4+20）全部原子保存，进度到 120，结果可摊平", async () => {
    const store = new MemoryStore();
    const { parsed, session } = setupSession(store);
    const progress = [];
    const outcome = await runBatches({
      session, rows: parsed.rows, store,
      onProgress: ({ batch }) => progress.push(batch.index),
      tick: async () => {},
    });
    assert.equal(outcome.outcome, "done");
    assert.equal(session.done, 120);
    assert.equal(session.status, "done");
    assert.deepEqual(progress, [0, 1, 2, 3, 4]);
    const batches = await store.getBatches(session.id);
    assert.equal(batches.length, 5);
    assert.deepEqual(batches.map((b) => [b.start, b.end]),
      [[0, 25], [25, 50], [50, 75], [75, 100], [100, 120]]);
    const preds = flattenPreds(batches);
    assert.equal(preds.length, 120);
    for (let i = 0; i < 120; i += 1) {
      assert.ok(Math.abs(preds[i] - expected.rows[i].pred) < 5e-7);
    }
    const persisted = await store.getSession(session.id);
    assert.equal(persisted.done, 120);
    assert.equal(persisted.status, "done");
    assert.equal(persisted.featureCells.length, 120); // 特征原文也留在本机
  });

  test("第 3 批保存失败：进度停在 50，前两批保留；重试后完成且数值正确", async () => {
    const store = new MemoryStore();
    const { parsed, session } = setupSession(store);
    let armed = true;
    const fault = new FaultStore(store, (batch) => {
      if (armed && batch.index === 2) {
        return new Error("注入的本地保存失败（演练）");
      }
      return null;
    });

    const failed = await runBatches({
      session, rows: parsed.rows, store: fault, tick: async () => {},
    });
    assert.equal(failed.outcome, "save_failed");
    assert.match(failed.error.message, /注入的本地保存失败/);
    assert.equal(failed.pending.index, 2);
    assert.equal(failed.pending.start, 50);
    assert.equal(session.done, 50); // 内存进度未推进
    const reloadedAfterFail = await store.getSession(session.id);
    assert.equal(reloadedAfterFail.done, 50); // 持久化进度也停在 50
    const batchesAfterFail = await store.getBatches(session.id);
    assert.deepEqual(batchesAfterFail.map((b) => b.index), [0, 1]); // 失败批未写入

    // 用户点“重试保存本批”：故障仍在但规则改为放行（等价于关闭演练开关）
    armed = false;
    const retried = await runBatches({
      session, rows: parsed.rows, store: fault, tick: async () => {},
    });
    assert.equal(retried.outcome, "done");
    assert.equal(session.done, 120);
    const batches = await store.getBatches(session.id);
    assert.deepEqual(batches.map((b) => b.index), [0, 1, 2, 3, 4]); // 同键幂等覆盖
    const preds = flattenPreds(batches);
    assert.equal(preds.length, 120);
    for (let i = 50; i < 120; i += 1) {
      assert.ok(Math.abs(preds[i] - expected.rows[i].pred) < 5e-7);
    }
  });

  test("刷新/重开续算：从存储重载会话，用原轮权重从 50 续到 120（即使“平台换轮”）", async () => {
    const store = new MemoryStore();
    const { parsed } = setupSession(store);
    // 首次运行在第 2 批失败，留下 50 行进度与原轮（第 1 轮）权重
    const s1 = createSession({
      id: expected.sha256, fileName: "PS-01_inspection.csv",
      fileSize: sampleBytes.length, parsed,
      weights: { roundNo: 1, structure: "vib-linreg-v1", W: expected.W, b: expected.b },
    });
    const failing = new FaultStore(store, (b) => (b.index === 2 ? new Error("fail") : null));
    const r1 = await runBatches({ session: s1, rows: parsed.rows, store: failing, tick: async () => {} });
    assert.equal(r1.outcome, "save_failed");

    // 模拟联网重开网页：新的控制器从同一本地存储读出会话（里面仍是第 1 轮权重）
    const reloaded = await store.getSession(expected.sha256);
    assert.equal(reloaded.roundNo, 1);
    assert.equal(reloaded.done, 50);
    // 平台此时已换到第 2 轮：续算绝不使用新权重——这里显式只传 reloaded 的 W/b
    const r2 = await runBatches({
      session: reloaded, rows: parsed.rows, store, tick: async () => {},
    });
    assert.equal(r2.outcome, "done");
    const batches = await store.getBatches(expected.sha256);
    const preds = flattenPreds(batches);
    assert.equal(preds.length, 120);
    // 续算部分必须等于第 1 轮原权重的 Python 参考值，而不是任意“新轮”权重
    for (let i = 0; i < 120; i += 1) {
      assert.ok(Math.abs(preds[i] - expected.rows[i].pred) < 5e-7, `row ${i}`);
    }
  });

  test("暂停在批间生效，已保存批次不丢", async () => {
    const store = new MemoryStore();
    const { parsed, session } = setupSession(store);
    const outcome = await runBatches({
      session, rows: parsed.rows, store,
      isPaused: () => session.done >= 25,
      tick: async () => {},
    });
    assert.equal(outcome.outcome, "paused");
    assert.equal(session.done, 25);
    const batches = await store.getBatches(session.id);
    assert.deepEqual(batches.map((b) => b.index), [0]);
  });

  test("同名异文身份规则：哈希不同则不能命中旧会话，同名记录可被识别为冲突", async () => {
    const store = new MemoryStore();
    const { parsed, session } = setupSession(store);
    await runBatches({ session, rows: parsed.rows, store, tick: async () => {} });

    // 构造同名但内容不同的 CSV（改一个特征值 + 多一行）
    const tampered = sampleText.replace("2.768436,6.635745", "9.999999,6.635745")
      + "1.0,2.0,1480,60.0,7.0\n";
    const tamperedBytes = new TextEncoder().encode(tampered);
    const tamperedSha = await sha256Hex(tamperedBytes);
    assert.notEqual(tamperedSha, expected.sha256);

    // 控制器身份判定的原语：按哈希查不到 → 再按同名找旧任务 → 冲突
    assert.equal(await store.getSession(tamperedSha), null);
    const all = await store.listSessions();
    const sameName = all.find((s) => s.fileName === "PS-01_inspection.csv" && s.id !== tamperedSha);
    assert.ok(sameName, "应找到同名旧任务");
    assert.equal(sameName.id, expected.sha256);
    // 旧任务进度完好，未被异文覆盖
    const old = await store.getSession(expected.sha256);
    assert.equal(old.done, 120);
  });
});
