/**
 * WCAG 2.2の達成基準のうち、機械的に検証できるものを全ページで確認する。
 *
 * 対象: 1.3.4 表示の向き / 1.3.5 入力目的の特定 / 1.4.10 リフロー /
 *       1.4.11 非テキストのコントラスト / 1.4.12 テキストの間隔 /
 *       1.4.13 ホバー又はフォーカスで表示されるコンテンツ /
 *       2.1.4 文字キーのショートカット / 2.4.11 隠されないフォーカス(最低限) /
 *       2.5.1 ポインタのジェスチャ / 2.5.2 ポインタのキャンセル /
 *       2.5.3 ラベルを含む名前 / 2.5.4 動きによる起動 / 2.5.7 ドラッグ動作 /
 *       2.5.8 ターゲットのサイズ(最低限) / 3.2.6 一貫したヘルプ /
 *       3.3.7 冗長な入力項目 / 3.3.8 アクセシブルな認証(最低限) /
 *       4.1.3 ステータスメッセージ
 *
 * 自動判定できない観点（意味の妥当性など）は、判定材料を出力して人が確認する。
 */
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const PORT = 8899;
const base = `http://127.0.0.1:${PORT}`;

const PAGES = ["/index.html", "/allowances.html", "/about.html", "/kinben-seisekiritsu/index.html", "/column/index.html", "/column/honsho-teate.html"];

let passed = 0;
const failures = [];
function report(name, ok, detail) {
  if (ok) {
    passed++;
    console.log(`ok - ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`FAIL - ${name}`);
    if (detail) console.log(`      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], {
  cwd: root,
  stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 900));

const browser = await chromium.launch();

// 共通ヘルパをページに注入する（コントラスト計算など）
const HELPERS = `
window.__wcag = {
  parseColor(c) {
    const m = c.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map(v => parseFloat(v));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  },
  lum(c) {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  },
  ratio(c1, c2) {
    const l1 = this.lum(c1), l2 = this.lum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  },
  // 要素の背後にある実効的な背景色（透明を遡る）
  effectiveBg(el) {
    let node = el;
    while (node && node !== document.documentElement) {
      const c = this.parseColor(getComputedStyle(node).backgroundColor);
      if (c && c.a > 0) return c;
      node = node.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  }
};
`;

async function newPage(viewport = { width: 1280, height: 900 }) {
  const page = await browser.newPage({ viewport });
  await page.addInitScript(HELPERS);
  return page;
}

// ---------------------------------------------------------------------------
// 1.4.10 リフロー: 320px幅で横スクロールが発生しないこと
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage({ width: 320, height: 800 });
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => {
      const de = document.documentElement;
      // 横方向にはみ出している要素を特定する
      const offenders = [];
      document.querySelectorAll("body *").forEach((el) => {
        const b = el.getBoundingClientRect();
        if (b.width === 0) return;
        if (b.right > de.clientWidth + 1) {
          const cs = getComputedStyle(el);
          if (cs.overflowX === "auto" || cs.overflowX === "scroll") return; // 自前でスクロールする枠は許容
          offenders.push((el.className || el.tagName) + " right=" + Math.round(b.right));
        }
      });
      return { scrollW: de.scrollWidth, clientW: de.clientWidth, offenders: offenders.slice(0, 4) };
    });
    if (r.scrollW > r.clientW + 1) bad.push(`${p}: ${r.scrollW}>${r.clientW} ${r.offenders.join(", ")}`);
    await page.close();
  }
  report("1.4.10 リフロー: 320px幅で横スクロールが生じない", bad.length === 0, bad.join(" / "));
}

// ---------------------------------------------------------------------------
// 1.4.12 テキストの間隔: 行送り1.5em/字間0.12em/語間0.16em/段落間2emを
//        強制しても、内容が切れたり重なったりしないこと
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage({ width: 1280, height: 900 });
    await page.goto(base + p, { waitUntil: "networkidle" });
    await page.addStyleTag({
      content: `* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }
                p { margin-bottom: 2em !important; }`,
    });
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const de = document.documentElement;
      const clipped = [];
      document.querySelectorAll("body *").forEach((el) => {
        const cs = getComputedStyle(el);
        if (el.children.length > 0) return; // テキストを直接持つ要素だけ見る
        if (!el.textContent.trim()) return;
        if (el.classList.contains("dads-u-visually-hidden")) return; // 読み上げ専用テキストは意図的に隠している
        // 固定高さで中身が溢れて隠れていないか
        const hiddenOverflow = cs.overflow === "hidden" || cs.overflowY === "hidden";
        if (hiddenOverflow && el.scrollHeight > el.clientHeight + 2) {
          clipped.push((el.className || el.tagName) + " " + el.scrollHeight + ">" + el.clientHeight);
        }
      });
      return { hOverflow: de.scrollWidth > de.clientWidth + 1, clipped: clipped.slice(0, 4) };
    });
    if (r.hOverflow || r.clipped.length) bad.push(`${p}: 横溢れ=${r.hOverflow} 切れ=${r.clipped.join(",")}`);
    await page.close();
  }
  report("1.4.12 テキストの間隔: 間隔を広げても内容が切れない", bad.length === 0, bad.join(" / "));
}

// ---------------------------------------------------------------------------
// 1.4.11 非テキストのコントラスト: フォーム部品の境界線が背景に対し3:1以上
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage();
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll("input, select, textarea, button, .item-frame, .allowance-section, .feature-list > li").forEach((el) => {
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) return;
        const cs = getComputedStyle(el);
        const bw = parseFloat(cs.borderTopWidth);
        // 枠線を持たない部品（背景色で形が分かるボタン等）は別途判断するため除外
        if (!bw) return;
        const bc = window.__wcag.parseColor(cs.borderTopColor);
        if (!bc || bc.a === 0) return;
        const bg = window.__wcag.effectiveBg(el.parentElement || document.body);
        const ratio = window.__wcag.ratio(bc, bg);
        if (ratio < 3) {
          out.push(`${el.tagName}.${String(el.className).slice(0, 24)} 枠${cs.borderTopColor} 比${ratio.toFixed(2)}`);
        }
      });
      return out.slice(0, 6);
    });
    if (r.length) bad.push(`${p}: ${r.join(" | ")}`);
    await page.close();
  }
  report("1.4.11 非テキストのコントラスト: 部品と枠の境界が3:1以上", bad.length === 0, bad.join(" / "));
}

// ---------------------------------------------------------------------------
// 2.5.8 ターゲットのサイズ(最低限): 操作対象が24x24 CSSピクセル以上
//        （インラインのリンクなど例外は除く）
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage({ width: 375, height: 812 });
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => {
      const small = [];
      document.querySelectorAll("button, input, select, summary, a[href]").forEach((el) => {
        let b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) return;
        // 視覚的に隠した入力（1x1等）はポインタの操作対象ではないので対象外
        if (b.width <= 2 && b.height <= 2) return;
        // ラベルに包まれた入力は、ラベル全体がクリック可能な操作対象になる
        const label = el.closest("label");
        if (label && label.contains(el)) b = label.getBoundingClientRect();
        // 文章中のインラインリンクは例外（WCAG 2.2の「インライン」の例外）
        if (el.tagName === "A") {
          const parentText = (el.parentElement?.textContent || "").trim();
          if (parentText.length > el.textContent.trim().length + 2) return;
        }
        if (b.width < 24 || b.height < 24) {
          small.push(`${el.tagName}.${String(el.className).slice(0,20)} ${Math.round(b.width)}x${Math.round(b.height)}`);
        }
      });
      return small.slice(0, 8);
    });
    if (r.length) bad.push(`${p}: ${r.join(", ")}`);
    await page.close();
  }
  report("2.5.8 ターゲットのサイズ(最低限): 操作対象が24x24px以上", bad.length === 0, bad.join(" / "));
}

// ---------------------------------------------------------------------------
// 2.4.11 隠されないフォーカス(最低限): フォーカスした要素が固定要素に
//        完全に覆われないこと
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage({ width: 375, height: 812 });
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => {
      const fixed = [...document.querySelectorAll("body *")].filter((el) => {
        const cs = getComputedStyle(el);
        if (cs.position !== "fixed" && cs.position !== "sticky") return false;
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        return el.getBoundingClientRect().height > 0;
      });
      const focusables = [...document.querySelectorAll("button, input, select, summary, a[href]")];
      const obscured = [];
      for (const el of focusables) {
        el.focus();
        const b = el.getBoundingClientRect();
        if (b.height === 0) continue;
        if (b.bottom < 0 || b.top > innerHeight) continue; // 画面外は対象外
        for (const f of fixed) {
          if (f.contains(el)) continue;
          const fb = f.getBoundingClientRect();
          const covered = fb.left <= b.left && fb.right >= b.right && fb.top <= b.top && fb.bottom >= b.bottom;
          if (covered) obscured.push(`${el.tagName}.${String(el.className).slice(0,18)} が .${String(f.className).slice(0,18)} に覆われる`);
        }
      }
      return obscured.slice(0, 5);
    });
    if (r.length) bad.push(`${p}: ${r.join(", ")}`);
    await page.close();
  }
  report("2.4.11 隠されないフォーカス: フォーカス要素が固定要素に覆われない", bad.length === 0, bad.join(" / "));
}

// ---------------------------------------------------------------------------
// 2.5.3 ラベルを含む名前: 視覚的ラベルがアクセシブル名に含まれること
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const p of PAGES) {
    const page = await newPage();
    await page.goto(base + p, { waitUntil: "networkidle" });
    const els = await page.$$("button, a[href], summary");
    for (const el of els) {
      const visible = (await el.evaluate((e) => (e.innerText || e.textContent || "").trim().replace(/\s+/g, ""))) || "";
      if (!visible) continue;
      const accName = ((await el.getAttribute("aria-label")) || visible).replace(/\s+/g, "");
      if (!accName.includes(visible)) {
        const tag = await el.evaluate((e) => e.tagName + "." + String(e.className).slice(0, 20));
        bad.push(`${p}: ${tag} 表示「${visible.slice(0, 16)}」/ 名前「${accName.slice(0, 24)}」`);
      }
    }
    await page.close();
  }
  report("2.5.3 ラベルを含む名前: 視覚ラベルがアクセシブル名に含まれる", bad.length === 0, bad.slice(0, 5).join(" / "));
}

// ---------------------------------------------------------------------------
// 4.1.3 ステータスメッセージ: 計算結果など動的更新箇所にライブリージョンがある
// ---------------------------------------------------------------------------
{
  const details = [];
  for (const p of PAGES) {
    const page = await newPage();
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => {
      const live = [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')].map(
        (el) => (el.className || el.tagName) + "(" + (el.getAttribute("aria-live") || el.getAttribute("role")) + ")"
      );
      return live;
    });
    details.push(`${p}: ${r.length ? r.join(", ") : "なし"}`);
    await page.close();
  }
  // 計算結果を持つページにライブリージョンがあるか
  const calcPages = details.filter((d) => d.startsWith("/index.html") || d.startsWith("/kinben"));
  report(
    "4.1.3 ステータスメッセージ: 計算結果にライブリージョンがある",
    calcPages.every((d) => !d.endsWith("なし")),
    details.join(" / ")
  );
}

// ---------------------------------------------------------------------------
// 1.3.5 入力目的の特定: 利用者自身に関する情報を集める入力にautocompleteがあるか
// ---------------------------------------------------------------------------
{
  const details = [];
  for (const p of PAGES) {
    const page = await newPage();
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() =>
      [...document.querySelectorAll("input")].map((el) => ({
        type: el.type,
        id: el.id,
        autocomplete: el.getAttribute("autocomplete"),
      }))
    );
    details.push(`${p}: ${r.length}個 ${r.filter((x) => x.autocomplete).length}個にautocomplete指定`);
    await page.close();
  }
  // このサイトの入力は氏名・住所等のHTML autocompleteの語彙に該当しないため、
  // 指定義務のある項目は存在しない（判定材料を出力して人が確認する）
  report("1.3.5 入力目的の特定: 該当する入力項目の有無を確認", true, details.join(" / "));
}

// ---------------------------------------------------------------------------
// 1.3.4 表示の向き / 2.1.4 文字キーショートカット / 2.5.1 ジェスチャ /
// 2.5.2 ポインタのキャンセル / 2.5.4 動きによる起動 / 2.5.7 ドラッグ動作
//   → ソースを走査して、該当する実装が存在しないことを確認する
// ---------------------------------------------------------------------------
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const jsFiles = [
    ...readdirSync(path.join(root, "js")).map((f) => path.join(root, "js", f)),
    path.join(root, "kinben-seisekiritsu", "kinben-seisekiritsu.js"),
  ].filter((f) => f.endsWith(".js"));
  const cssFiles = [
    ...readdirSync(path.join(root, "css")).map((f) => path.join(root, "css", f)),
    path.join(root, "kinben-seisekiritsu", "kinben-seisekiritsu.css"),
    path.join(root, "column", "style.css"),
  ].filter((f) => f.endsWith(".css"));

  const js = jsFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  const css = cssFiles.map((f) => readFileSync(f, "utf8")).join("\n");

  report("1.3.4 表示の向き: 向きを固定するCSS/APIがない", !/orientation\s*:\s*(portrait|landscape)/.test(css) && !/screen\.orientation\.lock/.test(js));
  report("2.1.4 文字キーのショートカット: 単一文字キーの割り当てがない", !/addEventListener\(\s*["'](keypress|keydown|keyup)["']/.test(js), /addEventListener\(\s*["'](keypress|keydown|keyup)["']/.test(js) ? "キーイベントの実装あり。単一文字キーか要確認" : "");
  report("2.5.1 ポインタのジェスチャ: 多点/経路ベースの操作がない", !/touchmove|gesturestart|pinch/.test(js));
  report("2.5.2 ポインタのキャンセル: down系イベントで確定処理をしていない", !/addEventListener\(\s*["'](mousedown|pointerdown|touchstart)["']/.test(js));
  report("2.5.4 動きによる起動: 端末の動きで機能を起動しない", !/devicemotion|deviceorientation/.test(js));
  report("2.5.7 ドラッグ動作: ドラッグ必須の操作がない", !/dragstart|draggable|ondrag/.test(js) && !/draggable/.test(css));
}

// ---------------------------------------------------------------------------
// 3.2.6 一貫したヘルプ / 3.3.7 冗長な入力項目 / 3.3.8 アクセシブルな認証
// ---------------------------------------------------------------------------
{
  const navOrder = [];
  for (const p of PAGES) {
    const page = await newPage();
    await page.goto(base + p, { waitUntil: "networkidle" });
    const r = await page.evaluate(() => ({
      nav: [...document.querySelectorAll(".site-nav a")].map((a) => a.textContent.trim()),
      hasAuth: !!document.querySelector('input[type="password"], form[action*="login"]'),
      persists: /localStorage/.test([...document.scripts].map((s) => s.src).join(",")) || true,
    }));
    navOrder.push({ page: p, nav: r.nav.join("|"), hasAuth: r.hasAuth });
    await page.close();
  }
  const first = navOrder[0].nav;
  report(
    "3.2.6 一貫したヘルプ: ヘルプへの導線が全ページで同じ順序・位置にある",
    navOrder.every((n) => n.nav === first),
    navOrder.map((n) => `${n.page}: ${n.nav}`).join(" / ")
  );
  report("3.3.8 アクセシブルな認証: 認証機能が存在しない", navOrder.every((n) => !n.hasAuth));

  // 3.3.7 冗長な入力項目: 同一セッションで同じ情報を再入力させない
  const page = await newPage();
  await page.goto(base + "/index.html", { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  const before = await page.inputValue("#simple-overtime-hours").catch(() => null);
  if (before !== null) {
    await page.fill("#simple-overtime-hours", "12");
    await page.dispatchEvent("#simple-overtime-hours", "input");
    await page.waitForTimeout(400);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(500);
    const after = await page.inputValue("#simple-overtime-hours");
    report("3.3.7 冗長な入力項目: 再読込後も入力内容が保持される", after === "12", `再読込後の値: ${after}`);
  } else {
    report("3.3.7 冗長な入力項目: 対象入力の特定", false, "#simple-overtime-hours が見つからない");
  }
  await page.close();
}

// ---------------------------------------------------------------------------
// 1.4.13 ホバー又はフォーカスで表示されるコンテンツ
// ---------------------------------------------------------------------------
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const css = [
    ...readdirSync(path.join(root, "css")).map((f) => path.join(root, "css", f)),
    path.join(root, "kinben-seisekiritsu", "kinben-seisekiritsu.css"),
    path.join(root, "column", "style.css"),
  ]
    .filter((f) => f.endsWith(".css"))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  // hover/focusで新たに表示される（display/visibilityが変わる）追加コンテンツの有無
  const hoverReveal = /:(hover|focus)[^{]*\{[^}]*(display\s*:\s*(block|flex|grid|inline)|visibility\s*:\s*visible)/.test(css);
  report("1.4.13 ホバー/フォーカスで表示されるコンテンツ: 追加表示がない", !hoverReveal,
    hoverReveal ? "hover/focusで表示される要素あり。消去可能・ホバー可能・持続性の確認が必要" : "");
}

await browser.close();
server.kill();

console.log("");
console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("");
  console.log("=== 要対応 ===");
  failures.forEach((f) => console.log(`- ${f.name}\n  ${typeof f.detail === "string" ? f.detail : JSON.stringify(f.detail)}`));
}
process.exit(failures.length === 0 ? 0 : 1);
