(function () {
  "use strict";

  // 出典: 人事院「国家公務員の諸手当の概要」（令和8年11月現在）の期別支給割合・成績率（令和8年度）。
  // 6月期と12月期で値が異なるため、支給期ごとに保持する。
  // december_before は給与法改正（人事院勧告の反映）前の12月期で、6月期と同じ値になる。
  const TERM_MONTHS = {
    june: {
      general: 1.2625,
      senior_manager: 1.0625,
      designated: 0.675,
    },
    december: {
      general: 1.2875,
      senior_manager: 1.0875,
      designated: 0.7,
    },
  };
  TERM_MONTHS.december_before = TERM_MONTHS.june;
  const form = document.getElementById("merit-rate-form");
  const salaryTableInput = document.getElementById("salary-table-type");
  const staffTypeField = document.getElementById("staff-type-field");
  const termInput = document.getElementById("term-amount");
  const meritInput = document.getElementById("merit-amount");
  const emptyResult = document.getElementById("empty-result");
  const calculatedResult = document.getElementById("calculated-result");
  const dependentBaseInput = document.getElementById("dependent-base-addition");
  const regionalPrefectureInput = document.getElementById("regional-prefecture");
  const regionalMunicipalityInput = document.getElementById("regional-municipality");
  const regionalRateInput = document.getElementById("regional-rate");
  const regionalLocationInputs = document.getElementById("regional-location-inputs");
  const regionalRateField = document.getElementById("regional-rate-input");
  const regionalRateStatus = document.getElementById("regional-rate-status");
  const STORAGE_KEY = "salary-calculator:kinben-seisekiritsu";

  const MERIT_CATEGORIES = {
    june: {
      general: { notGoodMax: 93.75, good: 102.25, excellentMin: 113.75, excellentPlusMin: 125.25, max: 318.75 },
      senior_manager: { notGoodMax: 112.75, good: 122.25, excellentMin: 134.75, excellentPlusMin: 149.25, max: 378.75 },
      designated: { notGoodMax: 93, good: 101.5, excellentMin: 115, excellentPlusMin: null, max: 215 },
    },
    december: {
      general: { notGoodMax: 96.25, good: 104.75, excellentMin: 116.25, excellentPlusMin: 127.75, max: 326.25 },
      senior_manager: { notGoodMax: 115.25, good: 124.75, excellentMin: 137.25, excellentPlusMin: 151.75, max: 386.25 },
      designated: { notGoodMax: 95.5, good: 104, excellentMin: 117.5, excellentPlusMin: null, max: 220 },
    },
  };
  MERIT_CATEGORIES.december_before = MERIT_CATEGORIES.june;

  function parseAmount(value) {
    const normalized = String(value).replace(/[０-９]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xfee0)
    );
    const digits = normalized.replace(/[,，\s円]/g, "");
    if (!/^\d+$/.test(digits)) return NaN;
    return Number(digits);
  }

  function formatInput(input) {
    const amount = parseAmount(input.value);
    if (Number.isFinite(amount)) input.value = amount.toLocaleString("ja-JP");
  }

  function saveFormState() {
    try {
      const data = {};
      form.querySelectorAll("input, select").forEach((input) => {
        const key = input.id || input.name;
        if (!key || (input.type === "radio" && !input.checked)) return;
        data[input.type === "radio" ? input.name : key] = input.value;
      });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      // localStorageを使用できない環境では保存しない。
    }
  }

  function restoreFormState() {
    let saved;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch {
      return;
    }
    if (!saved) return;

    const applyValue = (input) => {
      const key = input.type === "radio" ? input.name : input.id || input.name;
      const value = saved[key];
      if (value === undefined) return;
      if (input.type === "radio") {
        input.checked = input.value === value;
      } else if (input.tagName === "SELECT") {
        if (Array.from(input.options).some((option) => option.value === value && !option.disabled)) {
          input.value = value;
        }
      } else {
        input.value = value;
      }
    };

    form.querySelectorAll("input, select").forEach((input) => {
      if (input !== regionalMunicipalityInput) applyValue(input);
    });
    populateMunicipalities();
    applyValue(regionalMunicipalityInput);
    // 市区町村の復元で地域手当率を上書きせず、保存した直接選択値を優先する。
    applyValue(regionalRateInput);
    staffTypeField.hidden = salaryTableInput.value !== "administrative_1";
    updateRegionalInputMethod();
  }

  function showError(input, message) {
    const describedBy = input.getAttribute("aria-describedby");
    const error = describedBy
      ? document.getElementById(describedBy.split(" ").pop())
      : document.getElementById(`${input.id}-error`);
    input.setAttribute("aria-invalid", message ? "true" : "false");
    if (error) error.textContent = message;
  }

  const PERIOD_LABELS = { june: "2026年6月期", december: "2026年12月期" };
  // 成績区分の表の列。12月期は改定前・改定後を並べて示す。
  const MERIT_TABLE_COLUMNS = {
    june: [{ period: "june", label: "成績率" }],
    december: [
      { period: "december_before", label: "改定前" },
      { period: "december", label: "改定後" },
    ],
  };
  const revisionField = document.getElementById("revision-field");
  const revisionComparison = document.getElementById("revision-comparison");
  const UNMATCHED_CATEGORIES = ["区分を特定できません", "基準上限を超過"];
  const STAFF_TYPE_LABELS = {
    general: "一般職員",
    senior_manager: "特定管理職員（本府省課長等）",
    designated: "指定職職員",
  };
  const meritClassesScope = document.getElementById("merit-classes-scope");
  const meritClassesHead = document.getElementById("merit-classes-head");
  const meritClassesBody = document.getElementById("merit-classes-body");

  /** 現在の入力条件（俸給表・職員区分）に対応する職員区分のキーを返す。 */
  function currentStaffType() {
    return salaryTableInput.value === "designated" ? "designated" : form.elements["staff-type"].value;
  }

  /** 成績率を計算結果と同じ「102.25%」の形式にする（小数第2位まで固定）。 */
  function formatRatio(value) {
    return `${value.toFixed(2)}%`;
  }

  /** 12月期の改定前・改定後の選択（"after" / "before" / "unknown"）を返す。6月期ではnull。 */
  function currentRevisionBasis() {
    return form.elements["payment-period"].value === "december"
      ? form.elements["revision-basis"].value
      : null;
  }

  /** 支給期と改定前後の選択から、支給割合・成績率の表を引くキーを返す（「わからない」は改定後で代表する）。 */
  function currentBasisKey() {
    return currentRevisionBasis() === "before" ? "december_before" : form.elements["payment-period"].value;
  }

  function updateRevisionField() {
    revisionField.hidden = form.elements["payment-period"].value !== "december";
  }

  /**
   * 成績区分ごとの成績率の範囲を、表に載せる文字列の配列にする。
   * 狭い画面で数値の途中で折り返さないよう、「〜以上」「〜以下」の単位に分けて持つ。
   */
  function meritRangeTexts(category) {
    const hasExcellentPlus = category.excellentPlusMin !== null;
    return {
      特に優秀: hasExcellentPlus
        ? [`${formatRatio(category.excellentPlusMin)}以上`, `${formatRatio(category.max)}以下`]
        : ["該当なし"],
      優秀: hasExcellentPlus
        ? [`${formatRatio(category.excellentMin)}以上`, `${formatRatio(category.excellentPlusMin)}未満`]
        : [`${formatRatio(category.excellentMin)}以上`, `${formatRatio(category.max)}以下`],
      良好: [formatRatio(category.good)],
      良好でない: [`${formatRatio(category.notGoodMax)}以下`],
    };
  }

  /** 選択中の支給期・職員区分の成績区分と成績率の範囲を表に描画する（12月期は改定前・改定後の2列）。 */
  function renderMeritClasses() {
    const paymentPeriod = form.elements["payment-period"].value;
    const staffType = currentStaffType();
    const columns = MERIT_TABLE_COLUMNS[paymentPeriod].map((column) => ({
      ...column,
      ranges: meritRangeTexts(MERIT_CATEGORIES[column.period][staffType]),
    }));
    meritClassesScope.textContent = `${PERIOD_LABELS[paymentPeriod]}・${STAFF_TYPE_LABELS[staffType]}の場合（令和8年度）`;

    const headRow = document.createElement("tr");
    ["成績区分", ...columns.map((column) => column.label)].forEach((label) => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      headRow.append(th);
    });
    meritClassesHead.replaceChildren(headRow);

    meritClassesBody.replaceChildren(
      ...["特に優秀", "優秀", "良好", "良好でない"].map((name) => {
        const tr = document.createElement("tr");
        tr.dataset.category = name;
        const th = document.createElement("th");
        th.scope = "row";
        th.textContent = name;
        tr.append(th);
        columns.forEach((column) => {
          const td = document.createElement("td");
          td.dataset.period = column.period;
          td.append(
            ...column.ranges[name].map((text) => {
              const span = document.createElement("span");
              span.className = "merit-range-part";
              span.textContent = text;
              return span;
            })
          );
          tr.append(td);
        });
        return tr;
      })
    );
  }

  /**
   * 計算結果の区分に該当する行と、計算に使った列（改定前・改定後）のセルを強調する。
   * 該当なし・特定できない場合は何も強調しない。
   */
  function highlightMeritClass(categoryName, period) {
    meritClassesBody.querySelectorAll("tr").forEach((tr) => {
      const matched = tr.dataset.category === categoryName;
      tr.classList.toggle("is-matched", matched);
      if (matched) tr.setAttribute("aria-current", "true");
      else tr.removeAttribute("aria-current");
      tr.querySelectorAll("td").forEach((td) => {
        td.classList.toggle("is-matched", matched && td.dataset.period === period);
      });
    });
  }

  function classifyMeritRate(rate, staffType, period) {
    const category = MERIT_CATEGORIES[period][staffType];
    const rounded = Number(rate.toFixed(2));
    if (rounded > category.max) return "基準上限を超過";
    if (category.excellentPlusMin !== null && rounded >= category.excellentPlusMin) return "特に優秀";
    if (rounded >= category.excellentMin) return "優秀";
    if (Math.abs(rounded - category.good) < 0.011) return "良好";
    if (rounded <= category.notGoodMax) return "良好でない";
    return "区分を特定できません";
  }

  /**
   * 計算の内訳を表に描画する。改定前後が分からない場合は改定前・改定後の2列で示す。
   * 計算結果に使った列の「勤勉手当基礎額（推定）」のセルに id="result-base" を付ける。
   */
  function renderCalculationSteps(columns, result, amounts) {
    const table = document.getElementById("calculation-steps");
    const yen = (amount) => `${amount.toLocaleString("ja-JP")}円`;
    const rows = [
      ["期末手当", () => yen(amounts.termAmount)],
      ["期別支給割合", (column) => String(column.termMonths)],
      ["期末手当基礎額（推定）", (column) => yen(Math.round(amounts.termAmount / column.termMonths))],
      ["扶養手当", () => `−${yen(amounts.dependentAllowance)}`],
      ["扶養手当に係る地域手当", () => `−${yen(amounts.dependentRegionalAllowance)}`],
      ["勤勉手当基礎額（推定）", (column) => yen(Math.round(column.estimatedMeritBase)), "is-total"],
      ["勤勉手当", () => yen(amounts.meritAmount)],
      ["成績率", (column) => `${column.meritRate.toFixed(2)}%`, "is-total"],
    ];

    const children = [];
    if (columns.length > 1) {
      const head = document.createElement("thead");
      const headRow = document.createElement("tr");
      ["項目", ...columns.map((column) => (column.period === "december" ? "改定後" : "改定前"))].forEach((label) => {
        const th = document.createElement("th");
        th.scope = "col";
        th.textContent = label;
        headRow.append(th);
      });
      head.append(headRow);
      children.push(head);
    }
    const body = document.createElement("tbody");
    rows.forEach(([label, valueOf, className]) => {
      const tr = document.createElement("tr");
      if (className) tr.className = className;
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = label;
      tr.append(th);
      columns.forEach((column) => {
        const td = document.createElement("td");
        td.textContent = valueOf(column);
        if (label === "勤勉手当基礎額（推定）" && column === result) td.id = "result-base";
        tr.append(td);
      });
      body.append(tr);
    });
    children.push(body);
    table.replaceChildren(...children);
  }

  /**
   * 改定前後が分からない場合に、成績区分に当てはまる方を「可能性が高い」結果として選ぶ。
   * 片方だけが当てはまればそちら、両方・どちらも当てはまらなければ改定後を代表として返す。
   */
  function pickLikelyCandidate(candidates) {
    const matched = candidates.filter((candidate) => !UNMATCHED_CATEGORIES.includes(candidate.categoryName));
    return matched.length === 1 ? matched[0] : candidates.find((candidate) => candidate.period === "december");
  }

  /** 「わからない」を選んだときに、改定前・改定後の両方の結果と判定の説明を表示する。 */
  function renderRevisionComparison(candidates, result) {
    if (!candidates) {
      revisionComparison.hidden = true;
      revisionComparison.replaceChildren();
      return;
    }
    const matched = candidates.filter((candidate) => !UNMATCHED_CATEGORIES.includes(candidate.categoryName));
    const resultLabel = result.period === "december" ? "改定後" : "改定前";
    const otherLabel = result.period === "december" ? "改定前" : "改定後";
    let message;
    let supplement = "";
    if (matched.length === 1) {
      message = `${otherLabel}の支給割合で計算すると当てはまる成績区分がないため、${resultLabel}の金額で支給された可能性が高いです。`;
    } else if (matched.length === 2) {
      message = "改定前・改定後のどちらで計算しても当てはまる成績区分があるため、どちらの金額で支給されたかは機械的に判定できません。上の結果は改定後として計算しています。";
    } else {
      message = "改定前・改定後のどちらで計算しても当てはまる成績区分がありません。入力した金額や扶養手当・地域手当の設定に誤りがないか確認してください。";
      supplement = "※休職や年度途中の採用などで在職期間別割合や期間率が1にならない場合も、当てはまらないことがあります。";
    }

    const heading = document.createElement("p");
    heading.className = "revision-comparison__heading";
    heading.textContent = "改定前・改定後の両方で計算した結果";
    const list = document.createElement("dl");
    list.className = "revision-comparison__list";
    candidates.forEach((candidate) => {
      const item = document.createElement("div");
      item.classList.toggle("is-likely", matched.length === 1 && candidate === result);
      const term = document.createElement("dt");
      term.textContent = candidate.period === "december" ? "改定後" : "改定前";
      const detail = document.createElement("dd");
      // 狭い画面では成績率と区分名の間で折り返す
      [`${candidate.meritRate.toFixed(2)}%`, `（${candidate.categoryName}）`].forEach((text) => {
        const span = document.createElement("span");
        span.className = "revision-comparison__part";
        span.textContent = text;
        detail.append(span);
      });
      item.append(term, detail);
      list.append(item);
    });
    const note = document.createElement("p");
    note.className = "revision-comparison__message";
    note.textContent = message;
    const children = [heading, list, note];
    if (supplement) {
      const supplementNote = document.createElement("p");
      supplementNote.className = "revision-comparison__supplement";
      supplementNote.textContent = supplement;
      children.push(supplementNote);
    }
    // 改定前後を見分ける確認方法は、両方とも区分に当てはまって判定できない場合だけ示す
    if (matched.length === 2) {
      const tips = document.createElement("ul");
      tips.className = "revision-comparison__tips";
      [
        "12月の給与明細の俸給月額が、改定後の俸給表の金額になっているか確認する（なっていれば改定後の可能性が高い）。",
        "後日、賞与の差額が支給されるか確認する（支給されるなら、12月10日の支給額は改定前）。",
      ].forEach((text) => {
        const li = document.createElement("li");
        li.textContent = text;
        tips.append(li);
      });
      children.push(tips);
    }
    revisionComparison.replaceChildren(...children);
    revisionComparison.hidden = false;
  }

  function regionalRateLabel(rate) {
    return rate === 0 ? "0%（非支給地）" : `${Math.round(rate * 100)}%`;
  }

  function populateRegionalInputs() {
    const prefectures = [...new Set(REGIONAL_ALLOWANCE_LOCATIONS.map((location) => location.prefecture))];
    regionalPrefectureInput.innerHTML = '<option value="">都道府県を選ぶ</option>';
    prefectures.forEach((prefecture) => {
      regionalPrefectureInput.add(new Option(prefecture, prefecture));
    });

    const rates = [...new Set(REGIONAL_ALLOWANCE_LOCATIONS.map((location) => location.rate))]
      .sort((a, b) => b - a);
    regionalRateInput.innerHTML = "";
    rates.forEach((rate) => {
      regionalRateInput.add(new Option(regionalRateLabel(rate), String(rate)));
    });
    regionalRateInput.value = "0";
    populateMunicipalities();
  }

  function populateMunicipalities() {
    const locations = REGIONAL_ALLOWANCE_LOCATIONS.filter(
      (location) => location.prefecture === regionalPrefectureInput.value
    );
    regionalMunicipalityInput.innerHTML = `<option value="">${locations.length ? "市区町村等を選ぶ" : "先に都道府県を選ぶ"}</option>`;
    locations.forEach((location) => {
      regionalMunicipalityInput.add(new Option(location.municipality, location.code));
    });
    regionalMunicipalityInput.disabled = locations.length === 0;
  }

  function updateRegionalRateStatus() {
    if (!regionalMunicipalityInput.value) {
      regionalRateStatus.textContent = "市区町村を選ぶと、支給割合が自動で設定されます。";
      regionalRateStatus.classList.remove("is-selected");
      return;
    }
    regionalRateStatus.textContent = `設定された支給割合: ${regionalRateLabel(Number(regionalRateInput.value))}`;
    regionalRateStatus.classList.add("is-selected");
  }

  function updateRegionalInputMethod() {
    const useLocation = form.elements["regional-input-method"].value !== "rate";
    regionalLocationInputs.hidden = !useLocation;
    regionalRateField.hidden = useLocation;
  }

  function calculate(event) {
    event.preventDefault();
    const termAmount = parseAmount(termInput.value);
    const meritAmount = parseAmount(meritInput.value);
    const dependentAllowance = parseAmount(dependentBaseInput.value);
    const regionalRate = Number(regionalRateInput.value);
    const termValid = Number.isFinite(termAmount) && termAmount > 0;
    const meritValid = Number.isFinite(meritAmount) && meritAmount >= 0;
    const dependentBaseValid = Number.isFinite(dependentAllowance) && dependentAllowance >= 0;

    showError(termInput, termValid ? "" : "1円以上の期末手当を入力してください。" );
    showError(meritInput, meritValid ? "" : "0円以上の勤勉手当を入力してください。" );
    showError(dependentBaseInput, dependentBaseValid ? "" : "0円以上の加算額を入力してください。" );
    if (!termValid || !meritValid || !dependentBaseValid) return;

    formatInput(termInput);
    formatInput(meritInput);
    formatInput(dependentBaseInput);

    const staffType = salaryTableInput.value === "designated"
      ? "designated"
      : form.elements["staff-type"].value;
    const dependentRegionalAllowance = Math.floor(dependentAllowance * regionalRate);
    const dependentBaseAddition = dependentAllowance + dependentRegionalAllowance;
    const estimate = (period) => {
      const termMonths = TERM_MONTHS[period][staffType];
      const estimatedMeritBase = termAmount / termMonths - dependentBaseAddition;
      if (estimatedMeritBase <= 0) return null;
      const meritRate = (meritAmount / estimatedMeritBase) * 100;
      return {
        period,
        termMonths,
        estimatedMeritBase,
        meritRate,
        categoryName: classifyMeritRate(meritRate, staffType, period),
      };
    };

    const revisionBasis = currentRevisionBasis();
    const candidates = revisionBasis === "unknown"
      ? [estimate("december_before"), estimate("december")]
      : [estimate(currentBasisKey())];
    if (candidates.some((candidate) => candidate === null)) {
      showError(dependentBaseInput, "期末手当から推定される算定基礎額より小さい金額を入力してください。" );
      return;
    }
    const result = revisionBasis === "unknown" ? pickLikelyCandidate(candidates) : candidates[0];

    document.getElementById("result-rate").textContent = result.meritRate.toFixed(2);
    document.getElementById("result-category").textContent = result.categoryName;
    renderMeritClasses();
    highlightMeritClass(result.categoryName, result.period);
    renderCalculationSteps(revisionBasis === "unknown" ? candidates : [result], result, {
      termAmount,
      meritAmount,
      dependentAllowance,
      dependentRegionalAllowance,
    });
    renderRevisionComparison(revisionBasis === "unknown" ? candidates : null, result);
    emptyResult.hidden = true;
    calculatedResult.hidden = false;
    saveFormState();
  }

  [termInput, meritInput, dependentBaseInput].forEach((input) => {
    input.addEventListener("blur", () => formatInput(input));
    input.addEventListener("input", () => showError(input, ""));
  });

  function resetResult() {
    emptyResult.hidden = false;
    calculatedResult.hidden = true;
    renderRevisionComparison(null);
    renderMeritClasses();
  }

  salaryTableInput.addEventListener("change", () => {
    staffTypeField.hidden = salaryTableInput.value !== "administrative_1";
    resetResult();
  });
  form.querySelectorAll('input[name="staff-type"]').forEach((input) => {
    input.addEventListener("change", resetResult);
  });
  form.querySelectorAll('input[name="payment-period"]').forEach((input) => {
    input.addEventListener("change", () => {
      updateRevisionField();
      resetResult();
    });
  });
  form.querySelectorAll('input[name="revision-basis"]').forEach((input) => {
    input.addEventListener("change", resetResult);
  });
  form.querySelectorAll('input[name="regional-input-method"]').forEach((input) => {
    input.addEventListener("change", () => {
      updateRegionalInputMethod();
      resetResult();
    });
  });
  regionalPrefectureInput.addEventListener("change", () => {
    populateMunicipalities();
    updateRegionalRateStatus();
    resetResult();
  });
  regionalMunicipalityInput.addEventListener("change", () => {
    const location = REGIONAL_ALLOWANCE_LOCATIONS.find(
      (item) => item.code === regionalMunicipalityInput.value
    );
    if (location) regionalRateInput.value = String(location.rate);
    updateRegionalRateStatus();
    resetResult();
  });
  regionalRateInput.addEventListener("change", () => {
    const location = REGIONAL_ALLOWANCE_LOCATIONS.find(
      (item) => item.code === regionalMunicipalityInput.value
    );
    if (location && String(location.rate) !== regionalRateInput.value) {
      regionalMunicipalityInput.value = "";
    }
    updateRegionalRateStatus();
    resetResult();
  });

  form.addEventListener("input", saveFormState);
  form.addEventListener("change", saveFormState);
  form.addEventListener("focusout", saveFormState);

  populateRegionalInputs();
  restoreFormState();
  updateRevisionField();
  updateRegionalInputMethod();
  updateRegionalRateStatus();
  renderMeritClasses();

  form.addEventListener("submit", calculate);
})();
