/*
 * 站端回算页（station back-calculation）—— 无外部依赖的 ES 模块。
 *
 * 业务闭环：
 *   1. 巡检员选择与 examples/data 同格式的巡检 CSV（四项特征 + 可选 y_next）；
 *   2. 浏览器 GET /api/rounds/current/weights 取平台当前轮起始权重（.npz，
 *      响应头 X-Round-No 给出轮次），纯 JS 解析 ZIP/NPY；
 *   3. 用 y = W·x + b 逐行预测下一巡检周期振幅；
 *   4. 每 BATCH_SIZE 行算完，原子写入本机 IndexedDB（批次 + 会话进度同一事务），
 *      保存成功才推进进度；保存失败则停止并保留此前进度，可重试；
 *   5. 会话以 CSV 字节 SHA-256 为身份键，保存原轮权重；刷新/重开后重选原文件，
 *      哈希一致才从已保存位置用原轮权重续算；同名异文直接拒绝接续；
 *   6. 全部数据与预测只在浏览器本地，页面不向服务器上传任何 CSV/预测内容；
 *   7. 完成后按原行序生成预测 CSV 下载。
 *
 * 本文件前半部分为可在 Node 中直接导入测试的纯逻辑/存储/引擎；
 * 末尾的 DOM 引导仅在浏览器环境执行。
 */

export const FEATURES = [
  "vibration_rms",
  "vibration_peak",
  "rpm",
  "bearing_temp",
];

export const STRUCTURE_KEY = "vib-linreg-v1";
export const BATCH_SIZE = 25;
export const DB_NAME = "vib-backcalc";
export const DB_VERSION = 1;
export const RENDER_CAP = 500; // 结果表最多预览行数，完整结果以下载 CSV 为准

// ---------------------------------------------------------------------------
// CSV 解析（支持引号、逗号、CRLF、UTF-8 BOM）
// ---------------------------------------------------------------------------

/**
 * 把 CSV 文本解析为记录数组：`[{ cells: string[], line: number }]`。
 * 物理行号在引号内换行时也会累计。
 */
export function parseCsvRecords(text) {
  const records = [];
  let field = "";
  let row = [];
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    records.push({ cells: row, line: recordStartLine });
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
        if (c === "\n") line += 1;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      pushField();
    } else if (c === "\r") {
      // CRLF 的 CR 或老式 CR 换行：忽略，交由 LF 断行
    } else if (c === "\n") {
      pushRow();
      line += 1;
      recordStartLine = line;
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return records;
}

/**
 * 解析“与样例同格式”的巡检 CSV。
 *
 * 必需四列（按列名匹配，顺序不限）：vibration_rms / vibration_peak /
 * rpm / bearing_temp；样例里的 y_next 为训练目标，回算不需要，自动忽略。
 *
 * @returns {{headers:string[], featureHeaders:string[],
 *            rows:Array<{lineNo:number, cells:string[],
 *                        featureCells:string[4], x:number[4]}>,
 *            errors:string[]}}
 */
export function parseInspectionCsv(text) {
  const errors = [];
  const records = parseCsvRecords(text);
  if (records.length === 0) {
    return {
      headers: [],
      featureHeaders: FEATURES.slice(),
      rows: [],
      errors: ["CSV 为空，或缺少表头行"],
    };
  }

  const headers = records[0].cells.map((h) => h.replace(/^﻿/, "").trim());
  const colIndex = {};
  for (const f of FEATURES) {
    const idx = headers.findIndex((h) => h === f);
    if (idx === -1) {
      errors.push(`缺少必需列「${f}」；实际表头：${headers.join(" / ") || "(空)"}`);
    } else {
      colIndex[f] = idx;
    }
  }

  const rows = [];
  records.slice(1).forEach((rec, i) => {
    const cells = rec.cells;
    if (cells.every((c) => c.trim() === "")) return; // 跳过空行
    const lineNo = rec.line;
    // 缺列时该特征留空（表头错误已登记）；已映射的列仍逐行校验
    const featureCells = FEATURES.map((f) =>
      colIndex[f] === undefined ? "" : (cells[colIndex[f]] ?? "").trim());
    const x = [];
    featureCells.forEach((raw, j) => {
      const f = FEATURES[j];
      if (colIndex[f] === undefined) {
        x.push(Number.NaN);
        return;
      }
      const v = Number(raw);
      if (raw === "" || !Number.isFinite(v)) {
        errors.push(
          `第 ${lineNo} 行（第 ${i + 1} 条数据）列「${f}」` +
            `不是有限数值：${JSON.stringify(raw)}`,
        );
      }
      x.push(v);
    });
    rows.push({ lineNo, cells, featureCells, x });
  });

  if (rows.length === 0 && errors.length === 0) {
    errors.push("表头之后没有任何数据行");
  }
  return { headers, featureHeaders: FEATURES.slice(), rows, errors };
}

// ---------------------------------------------------------------------------
// 哈希
// ---------------------------------------------------------------------------

/** 字节数组的 SHA-256 十六进制（浏览器与 Node 18+ 均有 globalThis.crypto）。 */
export async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// 纯 JS 的 .npz（ZIP + NPY）读取，只覆盖平台写出的 vib-linreg-v1 权重
// ---------------------------------------------------------------------------

/** 解析单个 .npy 字节，返回头信息与数据视图。 */
export function parseNpy(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const magic = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]; // \x93NUMPY
  for (let i = 0; i < magic.length; i += 1) {
    if (u8[i] !== magic[i]) throw new Error("NPY 魔数错误，不是 .npy 数组");
  }
  const major = u8[6];
  const minor = u8[7];
  let headerLen;
  let headerStart;
  const headDv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (major === 1) {
    headerLen = headDv.getUint16(8, true);
    headerStart = 10;
  } else if (major === 2 || major === 3) {
    headerLen = headDv.getUint32(8, true);
    headerStart = 12;
  } else {
    throw new Error(`不支持的 NPY 版本 ${major}.${minor}`);
  }
  const header = new TextDecoder("latin1").decode(
    u8.subarray(headerStart, headerStart + headerLen),
  );
  const descrM = header.match(/'descr'\s*:\s*'([^']*)'/);
  const fortM = header.match(/'fortran_order'\s*:\s*(True|False)/);
  const shapeM = header.match(/'shape'\s*:\s*\(([^)]*)\)/);
  if (!descrM) throw new Error("NPY 头缺少 descr");
  const shape = shapeM
    ? shapeM[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map(Number)
    : [];
  return {
    descr: descrM[1],
    fortranOrder: fortM ? fortM[1] === "True" : false,
    shape,
    data: u8.subarray(headerStart + headerLen),
  };
}

function npyElementCount(npy) {
  return npy.shape.reduce((a, b) => a * b, 1);
}

/** 读取 float64 数组（支持 `<f8` / `>f8` / `=f8`）。 */
export function readFloat64Array(npy) {
  const count = npyElementCount(npy);
  const dv = new DataView(npy.data.buffer, npy.data.byteOffset, npy.data.byteLength);
  const little = npy.descr[0] !== ">"; // '<' 与 '=' 在 x86 上均为小端
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = dv.getFloat64(i * 8, little);
  }
  return out;
}

/** 读取 numpy 0 维 Unicode 字符串（如 structure 键）。 */
export function readNpyUnicode(npy) {
  const m = npy.descr.match(/[<>|]?U(\d+)/);
  const codePoints = m ? Number(m[1]) : npy.data.length / 4;
  const dv = new DataView(npy.data.buffer, npy.data.byteOffset, npy.data.byteLength);
  const little = npy.descr[0] !== ">";
  const cps = [];
  for (let i = 0; i < codePoints; i += 1) {
    cps.push(dv.getUint32(i * 4, little));
  }
  return String.fromCodePoint(...cps).replace(/\0+$/g, "");
}

/**
 * 解析 .npz（ZIP 归档）。平台 `np.savez` 默认以 STORED 方式写入；
 * 若遇到 DEFLATE 条目则用 DecompressionStream('deflate-raw') 解压。
 *
 * @returns {Promise<{structure:string, W:number[], b:number}>}
 */
export async function parseNpz(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // 从尾部找 End Of Central Directory（注释最长 65535）
  let eocd = -1;
  const minI = Math.max(0, u8.length - 22 - 65535);
  for (let i = u8.length - 22; i >= minI; i -= 1) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 .npz 文件（找不到 ZIP 中央目录）");

  const cdCount = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  let p = cdOffset;
  for (let k = 0; k < cdCount; k += 1) {
    if (dv.getUint32(p, true) !== 0x02014b50) {
      throw new Error("ZIP 中央目录结构损坏");
    }
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const readEntry = async (name) => {
    const e = entries.get(name);
    if (!e) throw new Error(`权重文件缺少条目 ${name}`);
    const lo = e.localOffset;
    if (dv.getUint32(lo, true) !== 0x04034b50) {
      throw new Error("ZIP 本地文件头损坏");
    }
    const lNameLen = dv.getUint16(lo + 26, true);
    const lExtraLen = dv.getUint16(lo + 28, true);
    const dataStart = lo + 30 + lNameLen + lExtraLen;
    const data = u8.subarray(dataStart, dataStart + e.compSize);
    if (e.method === 0) return data;
    if (e.method === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("当前浏览器不支持 DEFLATE 解压，且权重为压缩打包");
      }
      const stream = new Blob([data]).stream().pipeThrough(
        new DecompressionStream("deflate-raw"),
      );
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new Error(`不支持的 ZIP 压缩方式: ${e.method}`);
  };

  const wNpy = parseNpy(await readEntry("W.npy"));
  const bNpy = parseNpy(await readEntry("b.npy"));
  const sNpy = parseNpy(await readEntry("structure.npy"));
  const structure = readNpyUnicode(sNpy);
  if (structure !== STRUCTURE_KEY) {
    throw new Error(`模型结构不匹配：得到 ${JSON.stringify(structure)}，要求 ${STRUCTURE_KEY}`);
  }
  const W = readFloat64Array(wNpy);
  const bArr = readFloat64Array(bNpy);
  if (W.length !== FEATURES.length) {
    throw new Error(`W 长度应为 ${FEATURES.length}，实际 ${W.length}`);
  }
  if (!W.every(Number.isFinite) || !Number.isFinite(bArr[0])) {
    throw new Error("权重包含 NaN 或无穷大");
  }
  return { structure, W, b: bArr[0] };
}

/**
 * 下载并解析平台当前轮起始权重。轮次以响应头 X-Round-No 为准。
 * @param {{baseUrl?:string, fetchImpl?:typeof fetch}} [opts]
 */
export async function fetchCurrentWeights(opts = {}) {
  const baseUrl = opts.baseUrl ?? "";
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const res = await fetchImpl(`${baseUrl}/api/rounds/current/weights`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`权重下载失败：HTTP ${res.status}`);
  const roundHeader = res.headers.get("X-Round-No");
  const buf = await res.arrayBuffer();
  const w = await parseNpz(new Uint8Array(buf));
  const roundNo = Number.parseInt(roundHeader ?? "", 10);
  return {
    roundNo: Number.isFinite(roundNo) ? roundNo : null,
    ...w,
    fetchedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 预测与结果 CSV
// ---------------------------------------------------------------------------

/** 单行线性预测：y = W·x + b。 */
export function predictRow(x, W, b) {
  let y = b;
  for (let i = 0; i < FEATURES.length; i += 1) y += W[i] * x[i];
  return y;
}

function csvEscapeCell(s) {
  const t = String(s ?? "");
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

/**
 * 按原行序生成预测 CSV。
 * 列：row_index, 四项特征（原样回显）, predicted_y_next（6 位小数）。
 */
export function buildPredictionCsv({ featureCells, preds }) {
  const header = ["row_index", ...FEATURES, "predicted_y_next"];
  const lines = [header.join(",")];
  featureCells.forEach((cells, i) => {
    const y = Number.isFinite(preds[i]) ? preds[i].toFixed(6) : "";
    lines.push(
      [i + 1, ...cells.map(csvEscapeCell), y].join(","),
    );
  });
  return `${lines.join("\r\n")}\r\n`;
}

/** 生成下载文件名：<原文件名去扩展名>_backcalc_round<R>.csv */
export function outputFileName(fileName, roundNo) {
  const base = String(fileName || "inspection.csv").replace(/\.csv$/i, "");
  return `${base}_backcalc_round${roundNo ?? "x"}.csv`;
}

/** 触发浏览器下载（仅在浏览器环境调用）。 */
export function downloadTextFile(fileName, text) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ---------------------------------------------------------------------------
// 会话与存储
// ---------------------------------------------------------------------------

/**
 * 以 CSV 内容哈希为身份创建回算会话记录（首次批次保存时随批一起原子落库）。
 */
export function createSession({ id, fileName, fileSize, parsed, weights,
                                batchSize = BATCH_SIZE }) {
  const now = new Date().toISOString();
  return {
    id, // = CSV 字节 SHA-256，同一内容永远同一身份
    fileName,
    fileSize,
    sha256: id,
    rowCount: parsed.rows.length,
    headers: parsed.headers,
    featureHeaders: parsed.featureHeaders,
    featureCells: parsed.rows.map((r) => r.featureCells),
    roundNo: weights.roundNo,
    structure: weights.structure,
    W: weights.W.slice(),
    b: weights.b,
    batchSize,
    done: 0, // 已成功分批持久化的连续行数前缀
    status: "in_progress", // in_progress | done
    createdAt: now,
    updatedAt: now,
  };
}

/** 把按批保存的预测摊平为按原行序的数组（批次按 index 排序）。 */
export function flattenPreds(batches) {
  return batches
    .slice()
    .sort((a, b) => a.index - b.index)
    .flatMap((b) => b.preds);
}

/** 内存存储：Node 测试与 IndexedDB 不可用时的兜底，接口与 IdbStore 一致。 */
export class MemoryStore {
  constructor() {
    this.sessions = new Map();
    this.batches = new Map(); // `${sessionId}#${index}` -> batch
  }

  async listSessions() {
    return Array.from(this.sessions.values()).sort((a, b) =>
      (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  async getSession(id) {
    return this.sessions.get(id) ?? null;
  }

  async getBatches(id) {
    return Array.from(this.batches.values())
      .filter((b) => b.sessionId === id)
      .sort((a, b) => a.index - b.index);
  }

  async saveBatch(session, batch) {
    const persisted = {
      ...session,
      done: batch.end,
      status: batch.end >= session.rowCount ? "done" : "in_progress",
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(session.id, persisted);
    this.batches.set(`${session.id}#${batch.index}`, {
      sessionId: session.id,
      index: batch.index,
      start: batch.start,
      end: batch.end,
      preds: batch.preds.slice(),
    });
  }

  async deleteSession(id) {
    this.sessions.delete(id);
    for (const key of Array.from(this.batches.keys())) {
      if (key.startsWith(`${id}#`)) this.batches.delete(key);
    }
  }
}

/**
 * 浏览器 IndexedDB 存储。
 * `sessions` 存会话元数据 + 原轮权重 + 四特征原文；`batches` 存每批预测。
 * saveBatch 在同一个 readwrite 事务里写批次和会话进度——事务提交才算保存成功，
 * 因此“批次结果”与“已保存进度”要么同时生效，要么都不生效。
 */
export class IdbStore {
  constructor(dbName = DB_NAME, version = DB_VERSION) {
    this.dbName = dbName;
    this.version = version;
    this.db = null;
  }

  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("sessions")) {
          db.createObjectStore("sessions", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("batches")) {
          const bs = db.createObjectStore("batches", {
            keyPath: ["sessionId", "index"],
          });
          bs.createIndex("sessionId", "sessionId", { unique: false });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        this.db.onversionchange = () => this.db.close();
        resolve();
      };
      req.onerror = () => reject(req.error || new Error("IndexedDB 打开失败"));
    });
  }

  _tx(storeNames, mode, work) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeNames, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error("IndexedDB 事务失败"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB 事务中止"));
      const ret = work(tx);
      if (ret && typeof ret.then === "function") {
        ret.then((v) => {
          result = v;
        }).catch(reject);
      }
    });
  }

  async listSessions() {
    return this._tx(["sessions"], "readonly", (tx) =>
      new Promise((resolve, reject) => {
        const req = tx.objectStore("sessions").getAll();
        req.onsuccess = () =>
          resolve((req.result || []).sort((a, b) =>
            (b.updatedAt || "").localeCompare(a.updatedAt || "")));
        req.onerror = () => reject(req.error);
      }));
  }

  async getSession(id) {
    return this._tx(["sessions"], "readonly", (tx) =>
      new Promise((resolve, reject) => {
        const req = tx.objectStore("sessions").get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      }));
  }

  async getBatches(id) {
    return this._tx(["batches"], "readonly", (tx) =>
      new Promise((resolve, reject) => {
        const req = tx
          .objectStore("batches")
          .index("sessionId")
          .getAll(IDBKeyRange.only(id));
        req.onsuccess = () =>
          resolve((req.result || []).sort((a, b) => a.index - b.index));
        req.onerror = () => reject(req.error);
      }));
  }

  async saveBatch(session, batch) {
    return this._tx(["sessions", "batches"], "readwrite", (tx) => {
      const persisted = {
        ...session,
        done: batch.end,
        status: batch.end >= session.rowCount ? "done" : "in_progress",
        updatedAt: new Date().toISOString(),
      };
      tx.objectStore("sessions").put(persisted);
      tx.objectStore("batches").put({
        sessionId: session.id,
        index: batch.index,
        start: batch.start,
        end: batch.end,
        preds: batch.preds,
      });
    });
  }

  async deleteSession(id) {
    return this._tx(["sessions", "batches"], "readwrite", (tx) => {
      tx.objectStore("sessions").delete(id);
      tx.objectStore("batches").index("sessionId").delete(IDBKeyRange.only(id));
    });
  }
}

/**
 * 存储故障装饰器：rule(batch, session) 返回 Error 时，本次保存直接失败、
 * 不触碰内层存储——用于“保存失败”演练与自动化测试。
 */
export class FaultStore {
  constructor(inner, rule) {
    this.inner = inner;
    this.rule = rule || (() => null);
  }

  listSessions() {
    return this.inner.listSessions();
  }

  getSession(id) {
    return this.inner.getSession(id);
  }

  getBatches(id) {
    return this.inner.getBatches(id);
  }

  deleteSession(id) {
    return this.inner.deleteSession(id);
  }

  async saveBatch(session, batch) {
    const err = this.rule(batch, session);
    if (err) throw err;
    return this.inner.saveBatch(session, batch);
  }
}

// ---------------------------------------------------------------------------
// 分批计算-保存引擎
// ---------------------------------------------------------------------------

const defaultTick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * 从 `session.done` 开始，按批计算并逐批持久化。
 *
 * 每批：切片 → 预测 → `store.saveBatch`；只有保存成功才推进内存中的
 * `session.done` 并回调 onProgress（UI 据此更新进度）。保存抛错时返回
 * `{outcome:"save_failed", pending}`，已保存的前缀与批次不受影响；
 * 再次调用本函数（同一 session 或刷新后从存储重载）会从 done 重算当前批，
 * 批次键相同，写入幂等。
 *
 * @returns {Promise<{outcome:"done"|"paused"|"save_failed",
 *                    error?:Error, pending?:object}>}
 */
export async function runBatches({ session, rows, store, isPaused,
                                   onProgress, tick = defaultTick }) {
  while (session.done < rows.length) {
    if (isPaused && isPaused()) {
      return { outcome: "paused" };
    }
    const index = Math.floor(session.done / session.batchSize);
    const start = session.done;
    const end = Math.min(start + session.batchSize, rows.length);
    const batchRows = rows.slice(start, end);
    const preds = batchRows.map((r) => predictRow(r.x, session.W, session.b));
    const batch = { index, start, end, preds };

    try {
      await store.saveBatch(session, batch);
    } catch (err) {
      return { outcome: "save_failed", error: err instanceof Error ? err : new Error(String(err)), pending: batch };
    }

    // 保存事务已提交：此刻才更新进度
    session.done = end;
    session.status = end >= session.rowCount ? "done" : "in_progress";
    session.updatedAt = new Date().toISOString();
    if (onProgress) onProgress({ session, batch });
    await tick();
  }
  return { outcome: "done" };
}

// ---------------------------------------------------------------------------
// 浏览器 DOM 引导
// ---------------------------------------------------------------------------

if (typeof document !== "undefined") {
  bootstrapBackcalcPage().catch((err) => {
    console.error("回算页初始化失败:", err);
    const box = document.getElementById("toast");
    if (box) {
      const el = document.createElement("div");
      el.className = "toast err";
      el.textContent = `页面初始化失败：${err.message}`;
      box.appendChild(el);
    }
  });
}

async function bootstrapBackcalcPage() {
  const $ = (id) => document.getElementById(id);

  const els = {
    platformRound: $("platformRound"),
    usedRound: $("usedRound"),
    storageKind: $("storageKind"),
    btnHealth: $("btnHealth"),
    weightPill: $("weightPill"),
    wRound: $("wRound"),
    wStruct: $("wStruct"),
    wW: $("wW"),
    wB: $("wB"),
    wTime: $("wTime"),
    btnRefreshWeights: $("btnRefreshWeights"),
    fileInput: $("fileInput"),
    btnPick: $("btnPick"),
    fileInfo: $("fileInfo"),
    conflictBox: $("conflictBox"),
    resumeHint: $("resumeHint"),
    sessionMeta: $("sessionMeta"),
    runPill: $("runPill"),
    progressBar: $("progressBar"),
    progressText: $("progressText"),
    saveError: $("saveError"),
    btnStart: $("btnStart"),
    btnPause: $("btnPause"),
    btnRetry: $("btnRetry"),
    btnDownload: $("btnDownload"),
    faultMode: $("faultMode"),
    faultBatch: $("faultBatch"),
    resumeList: $("resumeList"),
    resultBody: $("resultBody"),
    resultNote: $("resultNote"),
    toast: $("toast"),
  };

  const state = {
    store: null,
    weights: null, // 本次打开页面获取的平台当前轮权重
    platformRound: null,
    selected: null, // {file, sha, parsed}
    active: null, // {session, rows, mode}
    batches: [], // 已提交批次（用于表格/下载）
    running: false,
    paused: false,
    pendingResumeId: null,
  };

  function toast(msg, kind = "info") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    els.toast.appendChild(el);
    setTimeout(() => el.remove(), 7000);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]
    ));
  }

  const fmt6 = (n) => (Number.isFinite(n) ? n.toFixed(6) : "—");
  const shortHash = (h) => (h ? `${h.slice(0, 12)}…` : "—");

  // ------------------------------------------------------------- 存储初始化
  async function initStore() {
    try {
      const store = new IdbStore();
      await store.open();
      state.store = store;
      els.storageKind.textContent = "IndexedDB（本机浏览器，持久化）";
    } catch (err) {
      state.store = new MemoryStore();
      els.storageKind.textContent = "内存模式（IndexedDB 不可用，刷新后无法续算）";
      toast(`浏览器本地存储不可用，进度仅保留在当前页面：${err.message}`, "warn");
    }
  }

  // ------------------------------------------------------------- 平台状态/权重
  async function refreshPlatform() {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const h = await res.json();
      state.platformRound = h.current_round;
      els.platformRound.textContent = `第 ${h.current_round} 轮`;
      renderUsedRound();
    } catch {
      els.platformRound.textContent = "离线 / 平台不可达";
    }
  }

  function renderWeights(w) {
    els.wRound.textContent = `第 ${w.roundNo ?? "?"} 轮（${w.fetchedAt ? new Date(w.fetchedAt).toLocaleString() : ""}）`;
    els.wStruct.textContent = w.structure;
    els.wW.textContent = `[${w.W.map((v) => v.toFixed(6)).join(", ")}]`;
    els.wB.textContent = fmt6(w.b);
    els.wTime.textContent = w.fetchedAt ? new Date(w.fetchedAt).toLocaleString() : "—";
    els.weightPill.textContent = `第 ${w.roundNo ?? "?"} 轮已获取`;
    els.weightPill.className = "pill ok";
  }

  async function refreshWeights(announce = false) {
    els.weightPill.textContent = "获取中…";
    els.weightPill.className = "pill";
    try {
      const w = await fetchCurrentWeights();
      state.weights = w;
      renderWeights(w);
      if (!state.active) renderUsedRound();
      if (announce) toast(`已获取平台当前轮（第 ${w.roundNo} 轮）起始权重`, "ok");
      return w;
    } catch (err) {
      els.weightPill.textContent = "获取失败（可能离线）";
      els.weightPill.className = "pill err";
      els.wRound.textContent = "—";
      els.wStruct.textContent = "—";
      els.wW.textContent = "—";
      els.wB.textContent = "—";
      els.wTime.textContent = "—";
      throw err;
    }
  }

  function renderUsedRound() {
    const a = state.active;
    if (a) {
      const s = a.session;
      if (state.platformRound && state.platformRound !== s.roundNo) {
        els.usedRound.innerHTML =
          `第 <b>${s.roundNo}</b> 轮原权重` +
          `<span class="badge-warn">平台当前已是第 ${state.platformRound} 轮，续算沿用原轮权重</span>`;
      } else {
        els.usedRound.textContent = `第 ${s.roundNo} 轮（本任务保存的起始权重）`;
      }
      return;
    }
    if (state.weights) {
      els.usedRound.textContent = `第 ${state.weights.roundNo ?? "?"} 轮（新回算将使用平台当前起始权重）`;
    } else {
      els.usedRound.textContent = "未获取（联网打开本页自动获取）";
    }
  }

  // ------------------------------------------------------------- 文件选择/身份
  function renderFileInfo() {
    const sel = state.selected;
    if (!sel) {
      els.fileInfo.innerHTML = "";
      return;
    }
    const p = sel.parsed;
    els.fileInfo.innerHTML =
      `<div class="filemeta">` +
      `<b>${esc(sel.file.name)}</b> · ${(sel.file.size / 1024).toFixed(1)} KB · ` +
      `SHA-256 <span class="mono" title="${esc(sel.sha)}">${shortHash(sel.sha)}</span> · ` +
      `解析数据行 <b>${p.rows.length}</b> · 列：${p.headers.map(esc).join(", ")}` +
      `</div>`;
  }

  function showConflict(fileName, oldSession, newSha) {
    els.conflictBox.hidden = false;
    els.conflictBox.innerHTML =
      `<b>同名文件内容不一致，不能接续原进度。</b><br>` +
      `「${esc(fileName)}」在本机已有一份回算记录（第 ${oldSession.roundNo} 轮，` +
      `已保存 ${oldSession.done}/${oldSession.rowCount} 行，原内容 SHA-256 ` +
      `<span class="mono">${shortHash(oldSession.sha256)}</span>）；` +
      `本次选择的文件 SHA-256 为 <span class="mono">${shortHash(newSha)}</span>，` +
      `内容不同。按规则不能用它接续原任务。<br>` +
      `<button class="smallbtn" data-conflict="force-new">把当前文件作为<b>新回算任务</b>开始（使用平台当前轮权重）</button> ` +
      `<button class="secondary smallbtn" data-conflict="cancel">取消</button>`;
  }

  async function handleFile(file) {
    els.conflictBox.hidden = true;
    els.saveError.hidden = true;
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sha = await sha256Hex(bytes);
      const text = new TextDecoder("utf-8").decode(bytes);
      const parsed = parseInspectionCsv(text);
      if (parsed.errors.length > 0) {
        els.fileInfo.innerHTML =
          `<div class="banner err"><b>CSV 校验未通过，未开始计算：</b><ul>` +
          parsed.errors.slice(0, 20).map((e) => `<li>${esc(e)}</li>`).join("") +
          `</ul>${parsed.errors.length > 20 ? `<p>…另有 ${parsed.errors.length - 20} 条问题</p>` : ""}</div>`;
        toast(`CSV 格式校验失败（${parsed.errors.length} 个问题）`, "err");
        return;
      }

      state.selected = { file, sha, parsed };
      renderFileInfo();

      const existing = await state.store.getSession(sha);
      if (existing) {
        if (state.pendingResumeId && state.pendingResumeId !== existing.id) {
          // 提示重选的是另一个任务的原文件，但哈希命中了别的内容——以哈希为准
          toast("所选文件与提示的任务不匹配，已按文件内容匹配到对应记录", "warn");
        }
        await activateSession(existing, parsed.rows, { resumed: true });
        return;
      }

      // 哈希未命中：检查是否存在同名但内容不同的旧任务
      const all = await state.store.listSessions();
      const sameName = all.find((s) => s.fileName === file.name && s.id !== sha);
      if (sameName && !state.forceNew) {
        showConflict(file.name, sameName, sha);
        toast("同名文件内容不同，已阻止接续原进度", "err");
        return;
      }
      state.forceNew = false;

      // 新内容：必须先拿到平台当前轮权重
      let w = state.weights;
      if (!w) {
        try {
          w = await refreshWeights(false);
        } catch {
          throw new Error("尚未取得平台当前轮起始权重，且当前无法联网获取；" +
            "请先联网打开本页（权重会自动获取），或先完成一次权重获取后再选文件。");
        }
      }
      const session = createSession({
        id: sha, fileName: file.name, fileSize: file.size,
        parsed, weights: w, batchSize: BATCH_SIZE,
      });
      await activateSession(session, parsed.rows, { resumed: false, autoStart: true });
    } catch (err) {
      toast(`文件处理失败：${err.message}`, "err");
      els.fileInfo.innerHTML = `<div class="banner err">${esc(err.message)}</div>`;
    } finally {
      state.pendingResumeId = null;
    }
  }

  async function activateSession(session, rows, { resumed, autoStart }) {
    state.active = { session, rows };
    state.batches = await state.store.getBatches(session.id);
    state.lastError = null;
    state.paused = false;
    els.saveError.hidden = true;
    els.btnRetry.hidden = true;
    els.resumeHint.hidden = true;

    renderUsedRound();
    renderProgress();
    await renderResumeList();

    if (session.status === "done" || session.done >= session.rowCount) {
      toast(`该文件已完成回算（第 ${session.roundNo} 轮），可直接下载预测 CSV`, "ok");
    } else if (resumed) {
      toast(`已匹配原文件（SHA-256 一致）：从已保存的 ${session.done}/${session.rowCount} 行处，` +
        `用第 ${session.roundNo} 轮原权重续算`, "ok");
      startRun();
    } else if (autoStart) {
      startRun();
    }
  }

  // ------------------------------------------------------------- 进度/表格
  function renderProgress() {
    const a = state.active;
    if (!a) {
      els.sessionMeta.innerHTML = `<span class="muted">选择文件后显示所用轮次、文件与保存进度。</span>`;
      els.progressBar.style.width = "0%";
      els.progressText.textContent = "已保存 0 / 0 行";
      els.runPill.textContent = "待开始";
      els.runPill.className = "pill";
      els.btnStart.disabled = true;
      els.btnPause.disabled = true;
      els.btnDownload.disabled = true;
      renderTable();
      return;
    }
    const s = a.session;
    const pct = s.rowCount ? Math.min(100, (s.done / s.rowCount) * 100) : 0;
    els.progressBar.style.width = `${pct.toFixed(2)}%`;
    const totalBatches = Math.ceil(s.rowCount / s.batchSize);
    els.progressText.textContent =
      `已保存 ${s.done} / ${s.rowCount} 行 · 批次 ${Math.min(Math.ceil(s.done / s.batchSize) + (s.done < s.rowCount ? 1 : 0), totalBatches)} / ${totalBatches}` +
      ` · 每批 ${s.batchSize} 行，批批落盘`;

    const mismatch = state.platformRound && state.platformRound !== s.roundNo;
    els.sessionMeta.innerHTML =
      `<b>文件</b><span>${esc(s.fileName)} <span class="mono muted">${shortHash(s.sha256)}</span></span>` +
      `<b>所用轮次</b><span>第 ${s.roundNo} 轮起始权重${mismatch ? ` <span class="badge-warn">平台当前第 ${state.platformRound} 轮，仍用原轮</span>` : ""}</span>` +
      `<b>权重系数</b><span class="mono">W=[${s.W.map((v) => v.toFixed(4)).join(", ")}], b=${fmt6(s.b)}</span>` +
      `<b>任务状态</b><span>${s.status === "done" ? "已完成" : state.running ? "计算并分批保存中…" : s.done > 0 ? "已保存到 " + s.done + " 行，可续算" : "待开始"}</span>`;

    if (s.status === "done") {
      els.runPill.textContent = "已完成";
      els.runPill.className = "pill ok";
    } else if (state.running) {
      els.runPill.textContent = "运行中";
      els.runPill.className = "pill run";
    } else if (s.done > 0) {
      els.runPill.textContent = "已暂停/待续算";
      els.runPill.className = "pill warn";
    } else {
      els.runPill.textContent = "待开始";
      els.runPill.className = "pill";
    }

    els.btnStart.disabled = state.running || s.status === "done";
    els.btnStart.textContent = s.done > 0 && s.status !== "done" ? "继续回算" : "开始回算";
    els.btnPause.disabled = !state.running;
    els.btnDownload.disabled = s.done < s.rowCount;
    renderTable();
  }

  function renderTable() {
    const a = state.active;
    if (!a) {
      els.resultBody.innerHTML = `<tr><td colspan="6" class="muted">尚无已保存的预测结果。</td></tr>`;
      els.resultNote.textContent = "";
      return;
    }
    const preds = flattenPreds(state.batches);
    const shown = Math.min(preds.length, RENDER_CAP);
    if (preds.length === 0) {
      els.resultBody.innerHTML = `<tr><td colspan="6" class="muted">第一批保存成功后在此显示预测。</td></tr>`;
    } else {
      const rowsHtml = [];
      for (let i = 0; i < shown; i += 1) {
        const fc = a.rows[i] ? a.rows[i].featureCells : ["", "", "", ""];
        rowsHtml.push(
          `<tr><td>${i + 1}</td>` +
          `<td class="mono">${esc(fc[0])}</td><td class="mono">${esc(fc[1])}</td>` +
          `<td class="mono">${esc(fc[2])}</td><td class="mono">${esc(fc[3])}</td>` +
          `<td class="mono pred">${fmt6(preds[i])}</td></tr>`,
        );
      }
      els.resultBody.innerHTML = rowsHtml.join("");
    }
    els.resultNote.textContent = preds.length > RENDER_CAP
      ? `表格仅预览前 ${RENDER_CAP} 行；共已保存 ${preds.length} 行，完整结果请下载 CSV。`
      : `已保存并按原行序展示 ${preds.length} 行预测。`;
  }

  // ------------------------------------------------------------- 运行控制
  function makeFaultRule() {
    return (batch) => {
      const mode = els.faultMode.value;
      if (mode === "once") {
        els.faultMode.value = "off";
        return new Error(`演练注入：第 ${batch.index + 1} 批（行 ${batch.start + 1}–${batch.end}）保存被强制失败，一次性开关已复位`);
      }
      if (mode === "batch" && batch.index === Number(els.faultBatch.value || 0)) {
        return new Error(`演练注入：第 ${batch.index + 1} 批（行 ${batch.start + 1}–${batch.end}）保存被强制失败，该批未写入本机存储`);
      }
      return null;
    };
  }

  async function startRun() {
    const a = state.active;
    if (!a || state.running) return;
    const s = a.session;
    if (s.done >= s.rowCount) {
      renderProgress();
      return;
    }
    state.running = true;
    state.paused = false;
    els.saveError.hidden = true;
    els.btnRetry.hidden = true;
    renderProgress();

    const store = new FaultStore(state.store, makeFaultRule());
    try {
      const outcome = await runBatches({
        session: s,
        rows: a.rows,
        store,
        isPaused: () => state.paused,
        onProgress: ({ batch }) => {
          const i = state.batches.findIndex((b) => b.index === batch.index);
          if (i >= 0) state.batches[i] = batch;
          else state.batches.push(batch);
          state.batches.sort((x, y) => x.index - y.index);
          renderProgress();
        },
      });

      if (outcome.outcome === "done") {
        toast(`回算完成：${s.rowCount} 行预测已全部分批保存（第 ${s.roundNo} 轮权重），可下载 CSV`, "ok");
        await renderResumeList();
      } else if (outcome.outcome === "save_failed") {
        const b = outcome.pending;
        els.saveError.innerHTML =
          `<b>第 ${b.index + 1} 批（原行 ${b.start + 1}–${b.end}）保存失败：</b>` +
          `${esc(outcome.error.message || String(outcome.error))}<br>` +
          `此前已成功保存 <b>${s.done}</b> / ${s.rowCount} 行，此前的结果与进度均保留。` +
          `可排除存储问题后点「重试保存本批」；也可刷新/重开网页后重选原文件续算。`;
        els.saveError.hidden = false;
        els.btnRetry.hidden = false;
        toast(`第 ${b.index + 1} 批保存失败，进度停在已保存的 ${s.done} 行`, "err");
        await renderResumeList();
      } else if (outcome.outcome === "paused") {
        toast(`已在批间暂停，进度保存在 ${s.done} 行处`, "info");
      }
    } catch (err) {
      toast(`运行异常：${err.message}`, "err");
    } finally {
      state.running = false;
      renderProgress();
    }
  }

  function downloadActive() {
    const a = state.active;
    if (!a) return;
    const s = a.session;
    if (s.done < s.rowCount) {
      toast("尚有批次未保存成功，不能下载完整结果", "warn");
      return;
    }
    const preds = flattenPreds(state.batches);
    if (preds.length !== s.rowCount) {
      toast(`已保存结果不完整（${preds.length}/${s.rowCount}），请续算后再下载`, "err");
      return;
    }
    const csv = buildPredictionCsv({ featureCells: a.rows.map((r) => r.featureCells), preds });
    const name = outputFileName(s.fileName, s.roundNo);
    downloadTextFile(name, csv);
    toast(`预测 CSV 已开始下载：${name}`, "ok");
  }

  /** 不重新选文件，直接从已保存会话 + 批次生成下载（用于任务列表）。 */
  async function downloadSavedSession(id) {
    const s = await state.store.getSession(id);
    if (!s) return;
    const batches = await state.store.getBatches(id);
    const preds = flattenPreds(batches);
    if (s.status !== "done" || preds.length !== s.rowCount || !s.featureCells) {
      toast("该任务尚未完成，请点「重选原文件续算」后再下载", "warn");
      return;
    }
    const csv = buildPredictionCsv({ featureCells: s.featureCells, preds });
    const name = outputFileName(s.fileName, s.roundNo);
    downloadTextFile(name, csv);
    toast(`预测 CSV 已开始下载：${name}`, "ok");
  }

  // ------------------------------------------------------------- 任务列表
  async function renderResumeList() {
    let list = [];
    try {
      list = await state.store.listSessions();
    } catch (err) {
      els.resumeList.innerHTML = `<p class="muted">读取本机任务失败：${esc(err.message)}</p>`;
      return;
    }
    if (!list.length) {
      els.resumeList.innerHTML =
        `<p class="muted">本机暂无已保存的回算任务。选择 CSV 后，每批预测都会原子写入这里；` +
        `刷新或重开网页后可在下方任务上点「重选原文件续算」。</p>`;
      return;
    }
    const rows = list.map((s) => {
      const pct = s.rowCount ? Math.min(100, (s.done / s.rowCount) * 100) : 0;
      const done = s.status === "done" || s.done >= s.rowCount;
      return `
        <tr data-id="${esc(s.id)}">
          <td><b>${esc(s.fileName)}</b><br><span class="mono muted" title="${esc(s.sha256)}">${shortHash(s.sha256)}</span></td>
          <td>第 ${s.roundNo} 轮</td>
          <td>
            <div class="mini-progress"><div style="width:${pct.toFixed(1)}%"></div></div>
            <span class="mono">${s.done}/${s.rowCount}</span>
          </td>
          <td>${done ? '<span class="tag-ok">已完成</span>' : '<span class="tag-warn">未完成</span>'}</td>
          <td class="muted">${esc((s.updatedAt || "").replace("T", " ").slice(0, 19))}</td>
          <td class="actions">
            ${done
              ? `<button class="smallbtn" data-act="download" data-id="${esc(s.id)}">下载预测 CSV</button>`
              : `<button class="smallbtn" data-act="resume" data-id="${esc(s.id)}">重选原文件续算</button>`}
            <button class="smallbtn danger-ghost" data-act="delete" data-id="${esc(s.id)}">删除本机记录</button>
          </td>
        </tr>`;
    }).join("");
    els.resumeList.innerHTML =
      `<table><thead><tr><th>文件 / 内容哈希</th><th>所用轮次</th><th>已保存进度</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>`;
  }

  // ------------------------------------------------------------- 事件绑定
  els.btnPick.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = ""; // 允许再次选择同一文件
    if (file) await handleFile(file);
  });
  els.btnRefreshWeights.addEventListener("click", () => {
    refreshWeights(true).catch((err) => toast(`权重获取失败：${err.message}`, "err"));
  });
  els.btnHealth.addEventListener("click", () => {
    refreshPlatform();
    refreshWeights(false).catch(() => {});
  });
  els.btnStart.addEventListener("click", () => startRun().catch((e) => toast(e.message, "err")));
  els.btnPause.addEventListener("click", () => {
    state.paused = true;
    els.btnPause.disabled = true;
    toast("将在当前批次保存后暂停", "info");
  });
  els.btnRetry.addEventListener("click", () => {
    els.saveError.hidden = true;
    els.btnRetry.hidden = true;
    startRun().catch((e) => toast(e.message, "err"));
  });
  els.btnDownload.addEventListener("click", downloadActive);

  els.resumeList.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    const { act, id } = btn.dataset;
    if (act === "resume") {
      const s = await state.store.getSession(id);
      state.pendingResumeId = id;
      els.resumeHint.hidden = false;
      els.resumeHint.innerHTML =
        `续算提示：请选择<b>当初的原文件</b>「${esc(s ? s.fileName : id)}」` +
        `（SHA-256 前缀 <span class="mono">${shortHash(s ? s.sha256 : id)}</span>）。` +
        `浏览器会校验内容哈希，同名但内容不同的文件不能接续。`;
      els.fileInput.click();
    } else if (act === "download") {
      try {
        await downloadSavedSession(id);
      } catch (err) {
        toast(`下载失败：${err.message}`, "err");
      }
    } else if (act === "delete") {
      const s = await state.store.getSession(id);
      if (!window.confirm(`确认删除本机回算记录「${s?.fileName || id}」及其全部预测？此操作只影响本浏览器。`)) {
        return;
      }
      await state.store.deleteSession(id);
      if (state.active && state.active.session.id === id) {
        state.active = null;
        state.batches = [];
        renderProgress();
      }
      await renderResumeList();
      toast("本机记录已删除", "ok");
    }
  });

  els.conflictBox.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-conflict]");
    if (!btn) return;
    if (btn.dataset.conflict === "cancel") {
      els.conflictBox.hidden = true;
      state.forceNew = false;
      return;
    }
    if (btn.dataset.conflict === "force-new" && state.selected) {
      state.forceNew = true;
      const sel = state.selected;
      await handleFile(sel.file);
    }
  });

  // URL 演练参数预置（自动化自测/演示）
  const q = new URLSearchParams(window.location.search);
  if (q.get("faultOnce") === "1") els.faultMode.value = "once";
  if (q.get("faultBatch") !== null) {
    els.faultMode.value = "batch";
    els.faultBatch.value = q.get("faultBatch");
  }

  // ------------------------------------------------------------- 启动
  await initStore();
  renderProgress();
  await renderResumeList();
  refreshPlatform();
  refreshWeights(false).catch(() => {
    toast("当前未能获取平台权重：若已有保存任务，重选原文件仍可离线续算；新回算需联网获取一次权重。", "warn");
  });
}
