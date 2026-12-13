/**
 * 成績率逆算機（kinben-seisekiritsu/）の網羅テスト。
 *
 * 本物のページをブラウザで開き、本番コードとは独立に書いたオラクル（人事院「国家公務員の諸手当の概要」
 * 令和8年度の期別支給割合・成績率の表を転記した値と、BigIntによる厳密な有理数計算）と結果を突き合わせる。
 *
 *   A. 境界の最小単位スイープ: 6月期・12月期 × 3職員区分 × 複数の算定基礎額/扶養手当/地域手当率 で、
 *      成績率を0.00%から上限超過まで0.01%刻みで全点支給額に変換して入力し、区分判定を確認する。
 *   B. ランダム網羅: 全入力条件（期・俸給表・職員区分・地域手当率・扶養手当・期末手当・勤勉手当）を
 *      ランダムに振り、表示される成績率・区分・算定基礎額・計算式・エラー表示を厳密値と比較する。
 *   C. 入力文字列の解釈: 全角数字・カンマ・空白・「円」・不正値など。
 *   D. 実操作: 実際のクリック・入力・選択でも同じ結果になることと、期の切替で結果が消えること。
 *   F. 順方向→逆算の往復検算: 号俸・手当をランダム生成し、成績率を境界値/ランダム値で振って、
 *      本体のcalculateSalaryで期末・勤勉手当を導出→逆算機で元の成績率と完全一致することを確認する。
 *   E. 回帰: 環境変数 KINBEN_BASELINE_REF（例: HEAD）を指定すると、そのコミットの旧実装と
 *      6月期の全出力が完全一致することを確認する。
 *
 * 実行: node tests/kinben-seisekiritsu-exhaustive.mjs
 *   KINBEN_VARIANTS=6  スイープの条件バリエーション数（既定6、最大6）
 *   KINBEN_RANDOM=300000  Bのケース数
 */
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

// ---------------------------------------------------------------------------
// オラクル（本番コードとは独立。出典: 人事院「国家公務員の諸手当の概要」令和8年度）
// 成績率は 1/100% 単位の整数（例: 102.25/100 → 10225）で保持する。
// ---------------------------------------------------------------------------
const SPEC = {
  june: {
    general: { plus: 12525, max: 31875, ex: 11375, good: 10225, ng: 9375 },
    senior_manager: { plus: 14925, max: 37875, ex: 13475, good: 12225, ng: 11275 },
    designated: { plus: null, max: 21500, ex: 11500, good: 10150, ng: 9300 },
  },
  december: {
    general: { plus: 12775, max: 32625, ex: 11625, good: 10475, ng: 9625 },
    senior_manager: { plus: 15175, max: 38625, ex: 13725, good: 12475, ng: 11525 },
    designated: { plus: null, max: 22000, ex: 11750, good: 10400, ng: 9550 },
  },
};
// 期別支給割合（令和8年度）を1/10000月単位の整数で保持する
const TERM_M = {
  june: { general: 12625, senior_manager: 10625, designated: 6750 },
  december: { general: 12875, senior_manager: 10875, designated: 7000 },
};
const GOOD_TOLERANCE = 1; // 良好は「±0.01%」まで許容する（ページ実装の意図的な許容幅）

const effectiveType = (c) => (c.table === "designated" ? "designated" : c.staff);

/** hundredths（1/100%単位の整数）から区分を返す。 */
function classify(period, type, q) {
  const s = SPEC[period][type];
  if (q > s.max) return "基準上限を超過";
  if (s.plus !== null && q >= s.plus) return "特に優秀";
  if (q >= s.ex) return "優秀";
  if (Math.abs(q - s.good) <= GOOD_TOLERANCE) return "良好";
  if (q <= s.ng) return "良好でない";
  return "区分を特定できません";
}

const fmtHundredths = (q) => `${Math.floor(q / 100)}.${String(q % 100).padStart(2, "0")}`;
const fmtYen = (n) => Number(n).toLocaleString("ja-JP");

const FULLWIDTH = /[０-９]/g;
function parseAmount(value) {
  const normalized = String(value).replace(FULLWIDTH, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  const digits = normalized.replace(/[,，\s円]/g, "");
  if (!/^\d+$/.test(digits)) return NaN;
  return Number(digits);
}

const MSG = {
  term: "1円以上の期末手当を入力してください。",
  merit: "0円以上の勤勉手当を入力してください。",
  dep: "0円以上の加算額を入力してください。",
  base: "期末手当から推定される算定基礎額より小さい金額を入力してください。",
};

/**
 * 1ケースの期待値。term/merit/dep は入力文字列。
 * ambiguous: 厳密値がちょうど四捨五入の境界（浮動小数点の実装と一致しなくても仕様上問題ない）
 */
function expected(c) {
  const term = parseAmount(c.term);
  const merit = parseAmount(c.merit);
  const dep = parseAmount(c.dep);
  const err = { term: "", merit: "", dep: "" };
  if (!(Number.isFinite(term) && term > 0)) err.term = MSG.term;
  if (!(Number.isFinite(merit) && merit >= 0)) err.merit = MSG.merit;
  if (!(Number.isFinite(dep) && dep >= 0)) err.dep = MSG.dep;
  if (err.term || err.merit || err.dep) return { err, shown: false };

  const type = effectiveType(c);
  const M = BigInt(TERM_M[c.period][type]);
  const D = BigInt(dep);
  const T = BigInt(term);
  const Mt = BigInt(merit);
  const pct = BigInt(Math.round(c.rate * 100)); // 地域手当率は整数%
  const dr = (D * pct) / 100n; // floor（非負）
  const addition = D + dr;
  const den = T * 10000n - addition * M; // 算定基礎額 = den / M
  if (den <= 0n) {
    err.dep = MSG.base;
    return { err, shown: false, ambiguous: den === 0n };
  }
  // 成績率(1/100%) = merit / (den/M) * 10000 = merit*10000*M / den
  const num = Mt * 10000n * M;
  const twice = 2n * num + den;
  const q = twice / (2n * den); // 四捨五入（half up）
  const tie = twice % (2n * den) === 0n;
  // 算定基礎額（円）の四捨五入
  const baseTwice = 2n * den + M;
  const base = baseTwice / (2n * M);
  const baseTie = baseTwice % (2n * M) === 0n;
  const qn = Number(q);
  const months = Number(M) / 10000;
  // 内訳の期末手当基礎額（期末手当 ÷ 期別支給割合、円の四捨五入）
  const termBaseTwice = 2n * T * 10000n + M;
  const termBase = termBaseTwice / (2n * M);
  const termBaseTie = termBaseTwice % (2n * M) === 0n;
  return {
    err,
    shown: true,
    ambiguous: tie || baseTie || termBaseTie,
    rate: fmtHundredths(qn),
    cat: classify(c.period, type, qn),
    base: `${fmtYen(base)}円`,
    // 計算の内訳の表（行見出し:値 を | でつないだもの）
    formula: [
      `期末手当:${fmtYen(term)}円`,
      `期別支給割合:${months}`,
      `期末手当基礎額（推定）:${fmtYen(termBase)}円`,
      `扶養手当:−${fmtYen(dep)}円`,
      `扶養手当に係る地域手当:−${fmtYen(dr)}円`,
      `勤勉手当基礎額（推定）:${fmtYen(base)}円`,
      `勤勉手当:${fmtYen(merit)}円`,
      `成績率:${fmtHundredths(qn)}%`,
    ].join("|"),
    q: qn,
  };
}

// ---------------------------------------------------------------------------
// 擬似乱数（再現性のため固定シード）
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// サーバー・ブラウザ
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};
const server = await new Promise((resolve) => {
  const s = createServer(async (req, res) => {
    const urlPath = decodeURIComponent(req.url.split("?")[0]);
    const filePath = path.join(root, urlPath === "/" ? "/index.html" : urlPath);
    try {
      const data = await readFile(filePath);
      res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  s.listen(0, "127.0.0.1", () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

let failures = 0;
const notes = [];
function report(name, mismatches, total, extra = "") {
  if (mismatches.length === 0) {
    console.log(`ok - ${name}（${total.toLocaleString("ja-JP")}件）${extra}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}: ${mismatches.length}件の不一致 / ${total.toLocaleString("ja-JP")}件`);
    mismatches.slice(0, 12).forEach((m) => console.error("    " + m));
  }
}

const PAGE_PATH = "/kinben-seisekiritsu/index.html";

// ページ内で1ケースを実行する関数をインストールする。
// fast=true: イベントを発火せず値を直接設定して送信（大量実行用）。
const INSTALL = () => {
  const form = document.getElementById("merit-rate-form");
  const $ = (id) => document.getElementById(id);
  window.__fast = (c) => {
    form.querySelector(`input[name="payment-period"][value="${c.period}"]`).checked = true;
    // オラクルは12月期を改定後の値で持つため、改定前後の選択は「改定後」に固定する
    // （E. 回帰の旧実装にはこの選択肢がないため、ある場合だけ設定する）
    const revisionAfter = form.querySelector('input[name="revision-basis"][value="after"]');
    if (revisionAfter) revisionAfter.checked = true;
    $("salary-table-type").value = c.table;
    form.querySelector(`input[name="staff-type"][value="${c.staff}"]`).checked = true;
    $("regional-rate").value = String(c.rate);
    $("dependent-base-addition").value = c.dep;
    $("term-amount").value = c.term;
    $("merit-amount").value = c.merit;
    // 結果表示を初期化してから送信（エラー時に「更新されない」ことを検出するため）
    $("calculated-result").hidden = true;
    $("empty-result").hidden = false;
    $("result-rate").textContent = "—";
    ["term-error", "merit-error", "dependent-base-error"].forEach((id) => ($(id).textContent = ""));
    form.requestSubmit();
    const shown = !$("calculated-result").hidden;
    return {
      shown,
      err: { term: $("term-error").textContent, merit: $("merit-error").textContent, dep: $("dependent-base-error").textContent },
      rate: $("result-rate").textContent,
      cat: $("result-category").textContent,
      base: $("result-base") ? $("result-base").textContent : "",
      // 旧実装（E. 回帰）には内訳の表がないため、旧来の計算式の要素で代用する
      formula: $("calculation-steps")
        ? [...$("calculation-steps").querySelectorAll("tbody tr")]
            .map((tr) => `${tr.querySelector("th").textContent}:${[...tr.querySelectorAll("td")].map((td) => td.textContent).join("/")}`)
            .join("|")
        : $("result-formula").textContent,
      selectOk: $("regional-rate").value === String(c.rate),
    };
  };
};

async function openPage(context) {
  const page = await (context || browser).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(base + PAGE_PATH);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForTimeout(300);
  await page.evaluate(INSTALL);
  page.__errors = errors;
  return page;
}

async function runChunked(page, cases, chunk = 4000) {
  const out = [];
  for (let i = 0; i < cases.length; i += chunk) {
    const part = cases.slice(i, i + chunk);
    const res = await page.evaluate((cs) => cs.map((c) => window.__fast(c)), part);
    for (const r of res) out.push(r);
  }
  return out;
}

function compare(c, got, wantTexts = true) {
  const want = expected(c);
  const tag = `[${c.period} ${c.table}/${c.staff} 地域${Math.round(c.rate * 100)}% 扶養${c.dep} 期末${c.term} 勤勉${c.merit}]`;
  if (!want.shown) {
    if (got.shown) return { msg: `${tag} エラーのはずが結果が表示された(${got.rate})`, ambiguous: want.ambiguous };
    const same = got.err.term === want.err.term && got.err.merit === want.err.merit && got.err.dep === want.err.dep;
    if (!same) return { msg: `${tag} エラー文言が違う 期待=${JSON.stringify(want.err)} 実際=${JSON.stringify(got.err)}`, ambiguous: want.ambiguous };
    return null;
  }
  if (!got.shown) return { msg: `${tag} 結果が表示されない err=${JSON.stringify(got.err)}`, ambiguous: want.ambiguous };
  if (got.rate !== want.rate) return { msg: `${tag} 成績率 期待=${want.rate} 実際=${got.rate}`, ambiguous: want.ambiguous };
  if (got.cat !== want.cat) return { msg: `${tag} 区分 率${want.rate} 期待=${want.cat} 実際=${got.cat}`, ambiguous: want.ambiguous };
  if (wantTexts) {
    if (got.base !== want.base) return { msg: `${tag} 算定基礎額 期待=${want.base} 実際=${got.base}`, ambiguous: want.ambiguous };
    if (got.formula !== want.formula) return { msg: `${tag} 計算式 期待=${want.formula} 実際=${got.formula}`, ambiguous: want.ambiguous };
  }
  return null;
}

// ---------------------------------------------------------------------------
// ページの前提（地域手当率の選択肢）
// ---------------------------------------------------------------------------
const mainPage = await openPage();
const RATES = await mainPage.evaluate(() => Array.from(document.getElementById("regional-rate").options).map((o) => Number(o.value)));
console.log(`地域手当率の選択肢: ${RATES.map((r) => Math.round(r * 100) + "%").join(", ")}`);

// ---------------------------------------------------------------------------
// A. 境界の最小単位スイープ
// ---------------------------------------------------------------------------
const VARIANTS = [
  { B: 200000n, D: 0n, rate: 0 },
  { B: 350000n, D: 13000n, rate: 0.2 },
  { B: 719280n, D: 31000n, rate: 0.2 },
  { B: 1000000n, D: 100000n, rate: 0.04 },
  { B: 500001n, D: 6500n, rate: 0.12 },
  { B: 1234567n, D: 80000n, rate: 0.16 },
].slice(0, Number(process.env.KINBEN_VARIANTS || 6));

function sweepCases(period, staff, table, v) {
  const type = table === "designated" ? "designated" : staff;
  const s = SPEC[period][type];
  const M = BigInt(TERM_M[period][type]);
  const pct = BigInt(Math.round(v.rate * 100));
  const addition = v.D + (v.D * pct) / 100n;
  const term = ((v.B + addition) * M) / 10000n; // 支給額は円未満切り捨て
  const cases = [];
  const truth = [];
  for (let q = 0; q <= s.max + 200; q++) {
    const merit = (v.B * BigInt(q)) / 10000n; // 勤勉手当（円未満切り捨て）
    cases.push({ period, table, staff, rate: v.rate, dep: String(v.D), term: String(term), merit: String(merit) });
    truth.push(q);
  }
  return { cases, truth, type };
}

{
  const t0 = Date.now();
  let total = 0;
  const mismatches = [];
  let toleranceHits = 0;
  const combos = [];
  for (const period of ["june", "december"]) {
    combos.push([period, "general", "administrative_1"]);
    combos.push([period, "senior_manager", "administrative_1"]);
    combos.push([period, "senior_manager", "designated"]); // 指定職: 職員区分ラジオがsenior_managerでも指定職として扱う
  }
  for (const v of VARIANTS) {
    for (const [period, staff, table] of combos) {
      const { cases, truth, type } = sweepCases(period, staff, table, v);
      const got = await runChunked(mainPage, cases);
      const s = SPEC[period][type];
      for (let i = 0; i < cases.length; i++) {
        total++;
        const q = truth[i];
        const wantRate = fmtHundredths(q);
        const wantCat = classify(period, type, q);
        if (Math.abs(q - s.good) === GOOD_TOLERANCE) toleranceHits++;
        const g = got[i];
        const tag = `[${period} ${type} 基礎額${v.B} 扶養${v.D} 地域${Math.round(v.rate * 100)}% 真の成績率${wantRate}]`;
        if (!g.shown) mismatches.push(`${tag} 結果が表示されない ${JSON.stringify(g.err)}`);
        else if (g.rate !== wantRate) mismatches.push(`${tag} 表示成績率=${g.rate}`);
        else if (g.cat !== wantCat) mismatches.push(`${tag} 区分 期待=${wantCat} 実際=${g.cat}`);
      }
    }
  }
  report(
    "A. 境界最小単位スイープ（0.01%刻み・全区分・全期・複数条件）",
    mismatches,
    total,
    `／良好の許容幅(±0.01%)に当たった点: ${toleranceHits}件／${((Date.now() - t0) / 1000).toFixed(1)}秒`
  );
  notes.push(`A: 良好(±0.01%)許容幅で「良好」となる点 ${toleranceHits}件（実装の意図的な許容幅として期待値に含めて照合）`);
}

// 境界の前後をより細かく（0.001%刻みの成績率）: 表示は四捨五入で0.01%単位になるため、
// 「真の成績率が境界の直下(−0.004%)なら四捨五入で境界値になる」という丸めの挙動も確認する。
{
  const v = { B: 719280n, D: 31000n, rate: 0.2 };
  const mismatches = [];
  let total = 0;
  for (const period of ["june", "december"]) {
    for (const [staff, table] of [["general", "administrative_1"], ["senior_manager", "administrative_1"], ["senior_manager", "designated"]]) {
      const type = table === "designated" ? "designated" : staff;
      const s = SPEC[period][type];
      const M = BigInt(TERM_M[period][type]);
      const pct = BigInt(Math.round(v.rate * 100));
      const addition = v.D + (v.D * pct) / 100n;
      const term = ((v.B + addition) * M) / 10000n;
      const thresholds = [s.plus, s.max, s.ex, s.good, s.ng].filter((x) => x !== null);
      const cases = [];
      const wants = [];
      for (const th of thresholds) {
        for (let milli = -30; milli <= 30; milli++) {
          // 真の成績率 = th/100 % + milli/1000 %  → 勤勉手当 = floor(B × 真の率)。1/100000単位で扱う
          const trueRate100000 = BigInt(th) * 10n + BigInt(milli); // 1/1000%単位 → 1/100000倍率
          const merit = (v.B * trueRate100000) / 100000n;
          cases.push({ period, table, staff, rate: v.rate, dep: String(v.D), term: String(term), merit: String(merit) });
          wants.push({ th, milli });
        }
      }
      const got = await runChunked(mainPage, cases);
      for (let i = 0; i < cases.length; i++) {
        total++;
        const w = expected(cases[i]); // 厳密値（円未満切り捨て後の入力からの逆算）
        const g = got[i];
        if (!w.ambiguous && (g.rate !== w.rate || g.cat !== w.cat)) {
          mismatches.push(`[${period} ${type} 境界${wants[i].th / 100}% ${wants[i].milli >= 0 ? "+" : ""}${wants[i].milli / 1000}%] 期待=${w.rate}/${w.cat} 実際=${g.rate}/${g.cat}`);
        }
      }
    }
  }
  report("A2. 境界±0.03%を0.001%刻みで（丸めの挙動）", mismatches, total);
}

// ---------------------------------------------------------------------------
// B. ランダム網羅（全入力条件）
// ---------------------------------------------------------------------------
function randomCases(n, seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const cases = [];
  for (let i = 0; i < n; i++) {
    const period = pick(["june", "december"]);
    const table = rnd() < 0.3 ? "designated" : "administrative_1";
    const staff = pick(["general", "senior_manager"]);
    const rate = pick(RATES);
    const dep = rnd() < 0.4 ? 0 : Math.floor(rnd() * 150000);
    const type = table === "designated" ? "designated" : staff;
    const M = TERM_M[period][type] / 10000;
    const dr = Math.floor((dep * Math.round(rate * 100)) / 100);
    const b = 100000 + Math.floor(rnd() * 1400000);
    let term;
    let merit;
    const mode = rnd();
    if (mode < 0.05) {
      // ほぼ無相関の乱暴な値（算定基礎額が0以下になるケースも含む）
      term = 1 + Math.floor(rnd() * 3000000);
      merit = Math.floor(rnd() * 5000000);
    } else {
      term = Math.floor((b + dep + dr) * M) + (rnd() < 0.3 ? Math.floor(rnd() * 101) - 50 : 0);
      merit = Math.floor(b * (rnd() * 3.3));
    }
    cases.push({ period, table, staff, rate, dep: String(dep), term: String(Math.max(term, 1)), merit: String(merit) });
  }
  return cases;
}

const RANDOM_N = Number(process.env.KINBEN_RANDOM || 300000);
const randomSet = randomCases(RANDOM_N, 20261210);
{
  const t0 = Date.now();
  const got = await runChunked(mainPage, randomSet);
  const mismatches = [];
  let ambiguous = 0;
  let errors = 0;
  let shown = 0;
  const catCount = {};
  for (let i = 0; i < randomSet.length; i++) {
    const r = compare(randomSet[i], got[i]);
    const w = expected(randomSet[i]);
    if (w.shown) {
      shown++;
      catCount[w.cat] = (catCount[w.cat] || 0) + 1;
    } else errors++;
    if (r) {
      if (r.ambiguous) ambiguous++;
      else mismatches.push(r.msg);
    }
    if (!got[i].selectOk) mismatches.push(`地域手当率の選択値を設定できない: ${randomSet[i].rate}`);
  }
  report(
    "B. ランダム全条件（成績率・区分・算定基礎額・計算式・エラー表示）",
    mismatches,
    randomSet.length,
    `／結果表示${shown.toLocaleString("ja-JP")}件・エラー${errors.toLocaleString("ja-JP")}件・丸め境界の除外${ambiguous}件／区分内訳 ${JSON.stringify(catCount)}／${((Date.now() - t0) / 1000).toFixed(1)}秒`
  );
}

// ---------------------------------------------------------------------------
// C. 入力文字列の解釈
// ---------------------------------------------------------------------------
{
  const forms = ["123456", "１２３４５６", "123,456", "1，234，567", " 123 456 ", "123456円", "1,234円", "０", "0", "00012", "", "  ", "abc", "-5", "12.5", "1e3", "0x10", "円", ",", "１２a", "٣٤٥", "99999999999", "1000000000"];
  const cases = [];
  for (const period of ["june", "december"]) {
    for (const term of forms) {
      for (const merit of forms) {
        for (const dep of ["0", "31,000", "３１０００", "", "x", "-1", "10000000"]) {
          cases.push({ period, table: "administrative_1", staff: "general", rate: 0.2, dep, term, merit });
        }
      }
    }
  }
  const got = await runChunked(mainPage, cases, 3000);
  const mismatches = [];
  let ambiguous = 0;
  cases.forEach((c, i) => {
    const r = compare(c, got[i]);
    if (r) (r.ambiguous ? ambiguous++ : mismatches.push(r.msg));
  });
  report("C. 入力文字列の解釈（全角・カンマ・空白・円・不正値・巨大値）", mismatches, cases.length, `／丸め境界の除外${ambiguous}件`);
}

// ---------------------------------------------------------------------------
// D. 実操作（クリック・入力・選択）
// ---------------------------------------------------------------------------
{
  const page = await openPage();
  const rnd = mulberry32(777);
  const mismatches = [];
  const N = Number(process.env.KINBEN_UI || 120);
  let total = 0;
  for (let i = 0; i < N; i++) {
    const c = randomCases(1, 1000 + i)[0];
    await page.check(`input[name="payment-period"][value="${c.period}"]`);
    if (c.period === "december") await page.check('input[name="revision-basis"][value="after"]');
    await page.selectOption("#salary-table-type", c.table);
    if (c.table === "administrative_1") await page.check(`input[name="staff-type"][value="${c.staff}"]`);
    await page.check('input[name="regional-input-method"][value="rate"]');
    await page.selectOption("#regional-rate", String(c.rate));
    await page.fill("#dependent-base-addition", c.dep);
    await page.fill("#term-amount", c.term);
    await page.fill("#merit-amount", c.merit);
    await page.click("button[type=submit]");
    const shown = await page.isVisible("#calculated-result");
    const got = {
      shown,
      err: {
        term: await page.textContent("#term-error"),
        merit: await page.textContent("#merit-error"),
        dep: await page.textContent("#dependent-base-error"),
      },
      rate: await page.textContent("#result-rate"),
      cat: await page.textContent("#result-category"),
      base: await page.textContent("#result-base"),
      formula: await page.$$eval("#calculation-steps tbody tr", (trs) =>
        trs
          .map((tr) => `${tr.querySelector("th").textContent}:${[...tr.querySelectorAll("td")].map((td) => td.textContent).join("/")}`)
          .join("|")
      ),
    };
    const want = expected(c);
    total++;
    if (want.ambiguous) continue;
    if (want.shown) {
      // 実操作では前回の結果が残りうるため、表示された場合のみ値を比較する
      const r = compare(c, got);
      if (r) mismatches.push(r.msg);
      // 期を切り替えると結果が消える
      const other = c.period === "june" ? "december" : "june";
      await page.check(`input[name="payment-period"][value="${other}"]`);
      const hidden = await page.isHidden("#calculated-result");
      const emptyShown = await page.isVisible("#empty-result");
      if (!hidden || !emptyShown) mismatches.push(`期の切替で結果が消えない(${c.period}→${other})`);
    } else if (got.shown && !(got.err.term || got.err.merit || got.err.dep)) {
      mismatches.push(`エラーのはずが結果表示: ${JSON.stringify(c)}`);
    }
  }
  if (page.__errors.length) mismatches.push(`コンソールエラー: ${page.__errors.slice(0, 3).join(" | ")}`);
  report("D. 実操作（クリック・入力・選択・期の切替で結果が消える）", mismatches, total);
  await page.close();
}

// 保存・復元: 期・職員区分・金額が再読み込み後も復元され、再計算結果が同じ
{
  const mismatches = [];
  let total = 0;
  for (const period of ["june", "december"]) {
    for (const [table, staff] of [["administrative_1", "general"], ["administrative_1", "senior_manager"], ["designated", "senior_manager"]]) {
      const page = await openPage();
      await page.check(`input[name="payment-period"][value="${period}"]`);
      if (period === "december") await page.check('input[name="revision-basis"][value="after"]');
      await page.selectOption("#salary-table-type", table);
      if (table === "administrative_1") await page.check(`input[name="staff-type"][value="${staff}"]`);
      await page.check('input[name="regional-input-method"][value="rate"]');
      await page.selectOption("#regional-rate", "0.12");
      await page.fill("#dependent-base-addition", "13000");
      await page.fill("#term-amount", "900000");
      await page.fill("#merit-amount", "800000");
      await page.click("button[type=submit]");
      const before = [await page.textContent("#result-rate"), await page.textContent("#result-category")];
      await page.reload();
      await page.waitForTimeout(300);
      const restoredPeriod = await page.isChecked(`input[name="payment-period"][value="${period}"]`);
      await page.click("button[type=submit]");
      const after = [await page.textContent("#result-rate"), await page.textContent("#result-category")];
      total++;
      if (!restoredPeriod || before.join() !== after.join()) {
        mismatches.push(`[${period} ${table}/${staff}] 復元後の期=${restoredPeriod} 前=${before} 後=${after}`);
      }
      await page.close();
    }
  }
  report("D2. 再読み込み後に期・条件・金額が復元され、同じ結果になる", mismatches, total);
}

// ---------------------------------------------------------------------------
// F. 順方向→逆算の往復検算
//    号俸・扶養手当・住居手当・本省手当・特別調整額・地域手当率・職員区分をランダムに生成し、
//    成績率を「境界値」と「ランダム値」で振って、本体の計算ロジック(js/calculator.js の
//    calculateSalary)で期末手当・勤勉手当の金額を導出する。その金額を逆算機に入力し、
//    成績率（小数第2位まで）と区分が元の成績率と完全一致することを確かめる。
// ---------------------------------------------------------------------------
const forwardCtx = { console };
vm.createContext(forwardCtx);
for (const f of ["js/regional-allowance-locations.js", "js/promotion-step-mapping.js", "js/data.js", "js/calculator.js"]) {
  vm.runInContext(readFileSync(path.join(root, f), "utf8"), forwardCtx, { filename: f });
}
const allowanceRatesR8 = JSON.parse(readFileSync(path.join(root, "data/allowance-rates-r8.json"), "utf8"));
vm.runInContext(`ALLOWANCE_RATES = ${JSON.stringify(allowanceRatesR8)};`, forwardCtx);
const CATALOGS = ["salary-tables-r8.json", "salary-tables-r9.json"].map((f) => JSON.parse(readFileSync(path.join(root, "data", f), "utf8")));
vm.runInContext(`SALARY_CATALOG = ${JSON.stringify(CATALOGS[0])};`, forwardCtx);

function forwardCases(n, seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const cases = [];
  const meta = [];
  for (let i = 0; i < n; i++) {
    const catalog = pick(CATALOGS);
    const designated = rnd() < 0.3;
    const tableKey = designated ? "designated" : "administrative_1";
    const table = catalog.tables[tableKey];
    let grade = 0;
    let step;
    if (designated) {
      step = int(1, table.steps.length);
    } else {
      grade = int(1, Object.keys(table.grades).length);
      step = int(1, table.grades[String(grade)].length);
    }
    const rate = pick(RATES);
    const options = designated ? [] : forwardCtx.getSpecialAdjustmentOptions(tableKey, grade);
    const useSpecial = options.length > 0 && rnd() < 0.65;
    const category = useSpecial ? pick(options) : null;
    const staffType = designated ? "designated" : category && (category.key === "type1" || category.key === "type2") ? "senior_manager" : "general";
    const period = pick(["june", "december"]);

    // 成績率の決め方: 境界値(40%)・一様ランダム(40%)・0.25%刻みのランダム(20%)
    const s = SPEC[period][staffType];
    const thresholds = [s.plus, s.max, s.ex, s.good, s.ng].filter((x) => x !== null);
    const mode = rnd();
    let q;
    let how;
    if (mode < 0.4) {
      q = Math.max(0, pick(thresholds) + int(-3, 3));
      how = "境界";
    } else if (mode < 0.8) {
      q = int(0, s.max + 150);
      how = "乱数";
    } else {
      q = 25 * int(0, Math.floor((s.max + 100) / 25));
      how = "25刻み";
    }

    const input = {
      tableKey,
      grade,
      step,
      regionalRate: rate,
      childUnder15Count: int(0, 4),
      child16to22Count: int(0, 3),
      parentCount: int(0, 2),
      housingAllowance: rnd() < 0.5 ? 0 : int(0, 28000),
      honshoAllowance: rnd() < 0.5 ? 0 : forwardCtx.getHonshoAllowanceAmountForTable(tableKey, grade),
      specialAdjustmentAllowance: category ? category.amount : 0,
      managementBonusAdditionRate: designated ? 0.25 : category ? forwardCtx.getManagementBonusAdditionRate(category.key) : 0,
      teishuMonthsJune: TERM_M.june[staffType] / 10000,
      teishuMonthsDecember: TERM_M.december[staffType] / 10000,
      bonusRoleStageAdditionRate: forwardCtx.getBonusRoleStageAdditionRate(tableKey, grade),
      meritRateJune: q / 10000,
      meritRateDecember: q / 10000,
      weekdayNormalHours: 0,
      weekdayNightHours: 0,
      holidayNormalHours: 0,
      holidayNightHours: 0,
    };
    const r = forwardCtx.calculateSalary(input, catalog);
    const term = period === "june" ? r.teishuJune : r.teishuDecember;
    const merit = period === "june" ? r.kinbenJune : r.kinbenDecember;
    cases.push({
      period,
      table: tableKey,
      // 指定職のときは職員区分ラジオの値を無視することも併せて確認する（ランダムに設定）
      staff: staffType === "senior_manager" ? "senior_manager" : designated ? pick(["general", "senior_manager"]) : "general",
      rate,
      dep: String(r.dependentAllowance),
      term: String(term),
      merit: String(merit),
    });
    // 厳密に一致すべきかの判定用に、算定基礎額から推定誤差の上限(1/100%単位)を求める。
    // 誤差要因: 勤勉手当の円未満切り捨て(＋浮動小数点で最大1円)、期末手当の円未満切り捨て、
    //           期末の地域手当と(勤勉の地域手当＋扶養への地域手当)の端数差(最大1円)。
    const months = TERM_M[period][staffType] / 10000;
    const rho = q / 10000;
    const errBound = (10000 * (2 + rho * (1 / months + 2))) / r.adjustedBonusBase;
    meta.push({ q, how, staffType, adjBase: r.adjustedBonusBase, errBound, salary: r.baseSalary, step, grade, tableKey, catalog: catalog === CATALOGS[0] ? "r8" : "r9" });
  }
  return { cases, meta };
}

const FORWARD_N = Number(process.env.KINBEN_FORWARD || 200000);
const forward = forwardCases(FORWARD_N, 20261211);
{
  const t0 = Date.now();
  const got = await runChunked(mainPage, forward.cases);
  const mismatches = [];
  const looseMismatches = [];
  let exact = 0;
  let limitZone = 0;
  let limitMaxDev = 0;
  const byHow = {};
  const byType = {};
  let minAdj = Infinity;
  let maxBound = 0;
  forward.cases.forEach((c, i) => {
    const m = forward.meta[i];
    const g = got[i];
    byHow[m.how] = (byHow[m.how] || 0) + 1;
    byType[m.staffType] = (byType[m.staffType] || 0) + 1;
    minAdj = Math.min(minAdj, m.adjBase);
    const wantRate = fmtHundredths(m.q);
    const wantCat = classify(c.period, m.staffType, m.q);
    const tag = `[${c.period} ${m.catalog} ${m.tableKey}${m.grade ? ` ${m.grade}級` : ""}${m.step}号 俸給${m.salary} 地域${Math.round(c.rate * 100)}% 扶養${c.dep} 期末${c.term} 勤勉${c.merit} 真の成績率${wantRate}(${m.how})]`;
    if (!g.shown) {
      mismatches.push(`${tag} 結果が表示されない ${JSON.stringify(g.err)}`);
      return;
    }
    if (m.errBound < 0.5) {
      // 誤差上限が0.005%未満 → 小数第2位まで完全に復元できるはず
      maxBound = Math.max(maxBound, m.errBound);
      if (g.rate !== wantRate) mismatches.push(`${tag} 成績率 期待=${wantRate} 実際=${g.rate}（誤差上限${m.errBound.toFixed(3)}/100%）`);
      else if (g.cat !== wantCat) mismatches.push(`${tag} 区分 期待=${wantCat} 実際=${g.cat}`);
      else exact++;
    } else {
      // 低俸給・極端に高い成績率の組み合わせは、円未満の端数だけで0.005%を超えうる（逆算の原理的な限界）。
      // この場合は表示値が誤差上限の範囲内であることだけを確認する。
      limitZone++;
      const dev = Math.abs(Number(g.rate.replace(".", "")) - m.q);
      limitMaxDev = Math.max(limitMaxDev, dev);
      if (dev > Math.ceil(m.errBound)) looseMismatches.push(`${tag} 乖離${dev}/100% が誤差上限${m.errBound.toFixed(3)}を超過`);
    }
  });
  report(
    "F. 順方向(号俸・手当をランダム生成→本体calculateSalaryで期末・勤勉を導出)→逆算の完全一致",
    mismatches.concat(looseMismatches),
    forward.cases.length,
    `／完全一致${exact.toLocaleString("ja-JP")}件・原理的な誤差限界域${limitZone}件(最大乖離${limitMaxDev}/100%)／成績率の決め方 ${JSON.stringify(byHow)}／区分 ${JSON.stringify(byType)}／最小の算定基礎額${minAdj}円／${((Date.now() - t0) / 1000).toFixed(1)}秒`
  );
}

// ---------------------------------------------------------------------------
// E. 回帰: 旧実装（指定コミット）と6月期の全出力が一致
// ---------------------------------------------------------------------------
const REF = process.env.KINBEN_BASELINE_REF;
if (REF) {
  const oldHtml = execSync(`git show ${REF}:kinben-seisekiritsu/index.html`, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const oldJs = execSync(`git show ${REF}:kinben-seisekiritsu/kinben-seisekiritsu.js`, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const context = await browser.newContext();
  await context.route("**/kinben-seisekiritsu/index.html", (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: oldHtml }));
  await context.route("**/kinben-seisekiritsu/kinben-seisekiritsu.js*", (r) => r.fulfill({ contentType: "text/javascript; charset=utf-8", body: oldJs }));
  const oldPage = await openPage(context);
  const juneRandom = randomSet.filter((c) => c.period === "june");
  const juneSweep = [];
  for (const v of VARIANTS.slice(0, 3)) {
    for (const [staff, table] of [["general", "administrative_1"], ["senior_manager", "administrative_1"], ["senior_manager", "designated"]]) {
      juneSweep.push(...sweepCases("june", staff, table, v).cases);
    }
  }
  const juneForward = forward.cases.filter((c) => c.period === "june");
  const set = [...juneRandom, ...juneSweep, ...juneForward];
  const [oldRes, newRes] = [await runChunked(oldPage, set), await runChunked(mainPage, set)];
  const mismatches = [];
  // 計算式は内訳表示に作り替えたため、旧実装との比較対象から外す
  const keys = ["shown", "rate", "cat", "base"];
  for (let i = 0; i < set.length; i++) {
    const o = oldRes[i];
    const n = newRes[i];
    const same = keys.every((k) => o[k] === n[k]) && JSON.stringify(o.err) === JSON.stringify(n.err);
    if (!same) mismatches.push(`[${set[i].table}/${set[i].staff} 扶養${set[i].dep} 期末${set[i].term} 勤勉${set[i].merit}] 旧=${JSON.stringify(o)} 新=${JSON.stringify(n)}`);
  }
  report(`E. 6月期の出力が旧実装(${REF})と完全一致`, mismatches, set.length);
  await context.close();
} else {
  notes.push("E: 旧実装との比較は KINBEN_BASELINE_REF 未指定のためスキップ");
}

if (mainPage.__errors.length) {
  failures++;
  console.error("FAIL - コンソールエラー:", mainPage.__errors.slice(0, 5));
}
await browser.close();
server.close();
notes.forEach((n) => console.log("注: " + n));
if (failures) {
  console.error(`\n${failures}件のテストが失敗しました`);
  process.exit(1);
}
console.log("\nすべての網羅テストに合格しました");
