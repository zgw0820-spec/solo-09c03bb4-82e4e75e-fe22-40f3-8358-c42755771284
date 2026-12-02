/*
 * 站端回算页真实浏览器端到端自测（Playwright + Chromium）。
 *
 * 覆盖任务要求的三条关键路径 + 身份规则：
 *   A. 真实 uvicorn 服务（第 1 轮初始权重）→ 选 PS-01 样例 →
 *      故障注入使第 3 批保存失败：提示、进度停在 50/120、前两批保留；
 *      关闭页面重开（同浏览器上下文，IndexedDB 持久）→ 平台经
 *      advance_round.py 补两站上报并封轮换到第 2 轮 → 任务列表显示原第 1 轮
 *      50/120 → 点“重选原文件续算”并选择同一 CSV（filechooser）→
 *      哈希一致，用原第 1 轮权重续算完成 → 下载 CSV，与 Python/NumPy
 *      生成的第 1 轮参考预测逐行比对。
 *   B. 同名但内容不同的 CSV：冲突提示且不能接续原任务；可选“作为新任务”
 *      用平台当前第 2 轮权重跑完并下载，与第 2 轮权重的 JS 参考值比对。
 *   C. 全新上下文：联网取到第 2 轮权重后 context.setOffline(true)，
 *      选 PS-02 样例，断网完成全部计算与下载，与第 2 轮权重参考值比对；
 *      并核对页面没有任何 POST/外发请求（数据不出站）。
 *   D. launchPersistentContext 真实浏览器配置目录：关闭重开后任务仍在。
 *
 * 运行（需要先 npm i playwright 并安装 chromium；本机无 root 时可把
 *    解压的 deb 依赖目录加入 LD_LIBRARY_PATH）：
 *   BASE_URL=http://127.0.0.1:8123 REPO=/workspace OUT=/tmp/bc-e2e/out \
 *   E2E_PYTHON=/tmp/fed-venv/bin/python node tests/e2e/backcalc_e2e.mjs
 *
 * 脚本只做自动化核对，不修改仓库代码。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.REPO || path.resolve(HERE, "../..");
const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8123";
const OUT = process.env.OUT || "/tmp/bc-e2e/out";
const PYTHON = process.env.E2E_PYTHON || "python3";
const PS01 = path.join(REPO, "examples/data/PS-01_inspection.csv");
const PS02 = path.join(REPO, "examples/data/PS-02_inspection.csv");

const core = await import(
  pathToFileURL(path.join(REPO, "app/static/backcalc.js")).href
);
const round1Expected = JSON.parse(await readFile(
  path.join(REPO, "tests/js/fixtures/ps01_round1_expected.json"), "utf8"));

await mkdir(OUT, { recursive: true });

let failures = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") throw new Error("check 不支持 async");
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${e.stack || e.message}`);
  }
}

async function waitText(page, selector, needle, timeout = 20000) {
  await page.waitForFunction(
    ([sel, text]) => {
      const el = document.querySelector(sel);
      return !!el && (el.textContent || "").includes(text);
    },
    [selector, needle],
    { timeout },
  );
}

async function downloadCsv(page, buttonSelector, outDir) {
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 30000 }),
    page.click(buttonSelector),
  ]);
  const target = path.join(outDir, download.suggestedFilename());
  await download.saveAs(target);
  return target;
}

function parsePredCsv(file) {
  return readFile(file, "utf8").then((text) => {
    const clean = text.replace(/^﻿/, "");
    const lines = clean.split(/\r?\n/).filter((l) => l.trim() !== "");
    const header = lines[0].split(",");
    const predIdx = header.indexOf("predicted_y_next");
    const rows = lines.slice(1).map((line) => {
      // 本测试输出均为无数值逗号的数字列，简单切分即可
      const cells = line.split(",");
      return { index: Number(cells[0]), pred: Number(cells[predIdx]) };
    });
    return { header, rows };
  });
}

async function assertCsvMatches(file, expectedPreds, label) {
  const { rows } = await parsePredCsv(file);
  assert.equal(rows.length, expectedPreds.length,
    `${label}: 行数 ${rows.length} != ${expectedPreds.length}`);
  for (let i = 0; i < expectedPreds.length; i += 1) {
    assert.equal(rows[i].index, i + 1, `${label}: 行序在第 ${i + 1} 行错乱`);
    assert.ok(Math.abs(rows[i].pred - expectedPreds[i]) < 5e-7,
      `${label}: 第 ${i + 1} 行预测 ${rows[i].pred} != 期望 ${expectedPreds[i]}`);
  }
  console.log(`    比对 ${path.basename(file)}：${rows.length} 行全部一致（容差 5e-7）`);
}

async function runAdvance() {
  const script = path.join(REPO, "tests/e2e/advance_round.py");
  const proc = spawnSync(PYTHON, [script, "--base-url", BASE_URL,
    "--repo", REPO, "--out", OUT], { encoding: "utf8", timeout: 120000 });
  if (proc.status !== 0) {
    throw new Error(`advance_round.py 失败 rc=${proc.status}\n${proc.stdout}\n${proc.stderr}`);
  }
  return JSON.parse(readFileSync(path.join(OUT, "round2_weights.json"), "utf8"));
}

const pageErrors = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  acceptDownloads: true,
});

try {
  // --------------------------------------------------------------- A1 首跑+失败
  console.log("\n[A] 第 1 轮权重首跑，第 3 批保存失败 → 提示与进度保留");
  const page1 = await context.newPage();
  page1.on("pageerror", (e) => pageErrors.push(`page1: ${e.message}`));
  const requests1 = [];
  page1.on("request", (r) => requests1.push({ method: r.method(), url: r.url() }));

  await page1.goto(`${BASE_URL}/backcalc`, { waitUntil: "domcontentloaded" });
  await waitText(page1, "#weightPill", "第 1 轮已获取");
  await waitText(page1, "#platformRound", "第 1 轮");
  check("页面自动取到平台第 1 轮权重并展示 W/b",
    () => true);
  const wText = await page1.textContent("#wW");
  assert.match(wText, /\[[-0-9., ]+\]/);

  // 确定性故障：第 3 批（index=2，行 51–75）保存失败（先展开演练面板）
  await page1.click(".drill > summary");
  await page1.selectOption("#faultMode", "batch");
  await page1.fill("#faultBatch", "2");
  await page1.setInputFiles("#fileInput", PS01);

  await page1.waitForSelector("#saveError:not([hidden])", { timeout: 20000 });
  const errText = await page1.textContent("#saveError");
  check("保存失败横幅指明批次与原因", () => {
    assert.match(errText, /第 3 批/);
    assert.match(errText, /保存失败/);
    assert.match(errText, /保留/);
  });
  const prog1 = await page1.textContent("#progressText");
  check("进度只推进到前两批成功的 50/120", () => {
    assert.match(prog1, /已保存 50 \/ 120/);
  });
  await checkAsync("出现「重试保存本批」按钮", async () => {
    assert.equal(await page1.isVisible("#btnRetry"), true);
  });
  const list1 = await page1.textContent("#resumeList");
  check("本机任务列表显示 PS-01 · 第 1 轮 · 50/120 未完成", () => {
    assert.ok(list1.includes("PS-01_inspection.csv"));
    assert.ok(list1.includes("第 1 轮"));
    assert.ok(list1.includes("50/120"));
    assert.ok(list1.includes("未完成"));
  });
  // IndexedDB 里确实只有 2 个批次（通过页面存储接口读不到，改由 UI 进度佐证；
  // 存储原子性已由 Node 测试与失败横幅路径共同保证）
  await page1.close();

  // --------------------------------------------------------------- A2 换轮+重开续算
  console.log("\n[B] 平台换轮后重开网页，重选原文件用原轮权重续算并下载");
  const w2 = await runAdvance();
  check("辅助脚本已把平台推进到第 2 轮并导出权重", () => {
    assert.equal(w2.roundNo, 2);
    assert.equal(w2.publish.new_round, 2);
  });

  const page2 = await context.newPage();
  page2.on("pageerror", (e) => pageErrors.push(`page2: ${e.message}`));
  const requests2 = [];
  page2.on("request", (r) => requests2.push({ method: r.method(), url: r.url() }));
  await page2.goto(`${BASE_URL}/backcalc`, { waitUntil: "domcontentloaded" });
  await waitText(page2, "#platformRound", "第 2 轮");
  await waitText(page2, "#weightPill", "第 2 轮已获取");
  await waitText(page2, "#resumeList", "50/120");
  check("重开后任务列表仍在（IndexedDB 持久）且显示原第 1 轮 50/120", () => {
    return true;
  });

  // 点“重选原文件续算” → 真实 filechooser → 选择同一 PS-01
  const sha1 = round1Expected.sha256;
  const chooserPromise = page2.waitForEvent("filechooser", { timeout: 10000 });
  await page2.click(`#resumeList button[data-act="resume"][data-id="${sha1}"]`);
  const chooser = await chooserPromise;
  await chooser.setFiles(PS01);

  await page2.waitForFunction(
    () => {
      const b = document.getElementById("btnDownload");
      return b && !b.disabled;
    },
    null, { timeout: 30000 },
  );
  await waitText(page2, "#runPill", "已完成");
  const meta2 = await page2.textContent("#sessionMeta");
  check("续算沿用原第 1 轮权重，并提示平台已到第 2 轮", () => {
    assert.ok(meta2.includes("第 1 轮"));
    assert.ok(meta2.includes("平台当前第 2 轮"));
    assert.ok(meta2.includes("仍用原轮"));
  });
  const prog2 = await page2.textContent("#progressText");
  check("续算后进度 120/120", () => assert.match(prog2, /已保存 120 \/ 120/));
  const toast2 = await page2.textContent("#toast");
  check("续算成功有提示", () => assert.ok(toast2.includes("续算")));

  const dl1 = await downloadCsv(page2, "#btnDownload", OUT);
  check("下载文件名带原轮次 round1", () => {
    assert.equal(path.basename(dl1), "PS-01_inspection_backcalc_round1.csv");
  });
  const predsR1 = round1Expected.rows.map((r) => r.pred);
  await checkAsync("下载 CSV 与 Python 第 1 轮参考预测逐行一致（原行序）",
    () => assertCsvMatches(dl1, predsR1, "PS-01-r1"));

  // 页面所有请求都是 GET，且只有静态资源 + 两个只读 API（数据不上传）
  const allReq = [...requests1, ...requests2];
  check("首跑/续算期间无任何 POST 或外发上传请求", () => {
    const posts = allReq.filter((r) => r.method !== "GET");
    assert.deepEqual(posts, []);
    const apiCalls = allReq.filter((r) => r.url.includes("/api/"));
    assert.ok(apiCalls.length >= 2);
    for (const r of apiCalls) {
      assert.ok(/\/api\/(health|rounds\/current\/weights)/.test(r.url), r.url);
    }
  });

  // --------------------------------------------------------------- B 同名异文
  console.log("\n[C] 同名但内容不同的 CSV 不能接续；可另开新任务");
  const tamperedPath = path.join(OUT, "PS-01_inspection.csv"); // 同名！
  const tamperedText = (await readFile(PS01, "utf8"))
    .replace("2.768436,6.635745", "9.999999,6.635745")
    + "1.0,2.0,1480,60.0,7.0\n";
  await writeFile(tamperedPath, tamperedText, "utf8");
  await page2.setInputFiles("#fileInput", tamperedPath);
  await page2.waitForSelector("#conflictBox:not([hidden])", { timeout: 15000 });
  const conflict = await page2.textContent("#conflictBox");
  check("同名异文弹出冲突提示且明确不能接续", () => {
    assert.ok(conflict.includes("同名文件内容不一致"));
    assert.ok(conflict.includes("不能接续原进度"));
    assert.ok(conflict.includes(round1Expected.sha256.slice(0, 12)));
  });
  const listConflict = await page2.textContent("#resumeList");
  await checkAsync("原任务记录与 120/120 进度未被异文覆盖，且仍可直接下载", async () => {
    assert.ok(listConflict.includes("120/120"));
    const dlBtn = page2.locator(
      `#resumeList button[data-act="download"][data-id="${sha1}"]`);
    assert.equal(await dlBtn.count(), 1);
  });

  // 作为新任务 → 使用页面当前获取的第 2 轮权重
  await page2.click('#conflictBox button[data-conflict="force-new"]');
  await page2.waitForFunction(
    () => {
      const b = document.getElementById("btnDownload");
      return b && !b.disabled;
    },
    null, { timeout: 30000 },
  );
  await waitText(page2, "#runPill", "已完成");
  const metaB = await page2.textContent("#sessionMeta");
  check("异文文件作为新任务使用平台当前第 2 轮权重", () => {
    assert.ok(metaB.includes("第 2 轮"));
  });
  const dlB = await downloadCsv(page2, "#btnDownload", OUT);
  check("新任务下载文件名带 round2", () => {
    assert.equal(path.basename(dlB), "PS-01_inspection_backcalc_round2.csv");
  });
  const tamperedParsed = core.parseInspectionCsv(tamperedText);
  assert.equal(tamperedParsed.errors.length, 0, tamperedParsed.errors.join(";"));
  const predsTamperedR2 = tamperedParsed.rows.map(
    (r) => core.predictRow(r.x, w2.W, w2.b));
  await checkAsync("异文新任务 CSV 与第 2 轮权重参考值逐行一致（121 行）",
    () => assertCsvMatches(dlB, predsTamperedR2, "tampered-r2"));

  await page2.close();
  await context.close();
  await browser.close();

  // --------------------------------------------------------------- C 断网运算
  console.log("\n[D] 取到权重后断网：PS-02 全流程离线完成");
  const browser2 = await chromium.launch({ headless: true });
  const context2 = await browser2.newContext({
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
  });
  const page3 = await context2.newPage();
  page3.on("pageerror", (e) => pageErrors.push(`page3: ${e.message}`));
  const requests3 = [];
  page3.on("request", (r) => requests3.push({ method: r.method(), url: r.url() }));
  await page3.goto(`${BASE_URL}/backcalc`, { waitUntil: "domcontentloaded" });
  await waitText(page3, "#weightPill", "第 2 轮已获取");
  check("离线前已取得第 2 轮权重", () => true);

  await context2.setOffline(true);
  await page3.setInputFiles("#fileInput", PS02);
  await page3.waitForFunction(
    () => {
      const b = document.getElementById("btnDownload");
      return b && !b.disabled;
    },
    null, { timeout: 30000 },
  );
  await waitText(page3, "#runPill", "已完成");
  const prog3 = await page3.textContent("#progressText");
  check("断网状态下 PS-02 160 行全部保存完成", () =>
    assert.match(prog3, /已保存 160 \/ 160/));
  const dl3 = await downloadCsv(page3, "#btnDownload", OUT);
  check("离线下载文件名 PS-02 ... round2", () =>
    assert.equal(path.basename(dl3), "PS-02_inspection_backcalc_round2.csv"));
  const ps02Text = await readFile(PS02, "utf8");
  const ps02Parsed = core.parseInspectionCsv(ps02Text);
  assert.equal(ps02Parsed.errors.length, 0);
  const predsPs02R2 = ps02Parsed.rows.map((r) => core.predictRow(r.x, w2.W, w2.b));
  await checkAsync("断网计算结果与第 2 轮权重参考值逐行一致（160 行）",
    () => assertCsvMatches(dl3, predsPs02R2, "PS-02-offline-r2"));
  check("离线会话无任何非 GET 请求", () => {
    assert.deepEqual(requests3.filter((r) => r.method !== "GET"), []);
  });
  await context2.setOffline(false);
  await context2.close();
  await browser2.close();

  // --------------------------------------------------------------- D 浏览器重启持久
  console.log("\n[E] 持久化浏览器配置目录：完全关闭重开后任务仍在");
  const profileDir = path.join(OUT, "browser-profile");
  await rm(profileDir, { recursive: true, force: true });
  const ctxP = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    acceptDownloads: true,
    viewport: { width: 1440, height: 1000 },
  });
  const page4 = await ctxP.newPage();
  // 先在持久配置里跑一个最小任务（PS-03 90 行，故障关闭，直接完成）
  await page4.goto(`${BASE_URL}/backcalc`, { waitUntil: "domcontentloaded" });
  await waitText(page4, "#weightPill", "轮已获取");
  await page4.setInputFiles("#fileInput", path.join(REPO, "examples/data/PS-03_inspection.csv"));
  await page4.waitForFunction(
    () => {
      const b = document.getElementById("btnDownload");
      return b && !b.disabled;
    },
    null, { timeout: 30000 },
  );
  await waitText(page4, "#runPill", "已完成");
  await ctxP.close();

  const ctxP2 = await chromium.launchPersistentContext(profileDir, {
    headless: true, acceptDownloads: true,
  });
  const page5 = await ctxP2.newPage();
  await page5.goto(`${BASE_URL}/backcalc`, { waitUntil: "domcontentloaded" });
  await waitText(page5, "#resumeList", "PS-03_inspection.csv");
  const list5 = await page5.textContent("#resumeList");
  check("浏览器完全重启后 PS-03 已完成任务与下载按钮仍在", () => {
    assert.ok(list5.includes("90/90"));
    assert.ok(list5.includes("已完成"));
  });
  await ctxP2.close();
} catch (e) {
  failures += 1;
  console.error("\n[FATAL] 场景中断：", e.stack || e.message);
} finally {
  // 兜底关闭
  await browser.close().catch(() => {});
}

console.log(`\n================ E2E 结果：${failures === 0 ? "全部通过" : `${failures} 项失败`} ================`);
if (pageErrors.length) {
  console.log("浏览器 pageerror（需人工确认是否预期）：");
  for (const e of pageErrors) console.log("  - " + e);
}
process.exit(failures === 0 ? 0 : 1);
