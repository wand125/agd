// 翻訳モジュール(オプトイン)。
//
// サーバーで AGD_TRANSLATE_URL を指定したときだけ app.js が読み込む。本体とのつなぎ目は
//   window.agdTranslate.init(config)   … 読み込み直後に 1 回
//   window.agdTranslate.render(el, s)  … カード・詳細画面を描くたび
//   window.agdTranslate.decorateLog(container, entries) … 会話ログを描き直すたび
// の 2 つだけで、ボタン・表示欄・スタイル・文言はこのファイルの中で完結させる。
// 使う本体の関数: t / esc / api / maskText / renderMarkdown / isMasked (core.js・i18n.js)
//
// 英語のカードのヘッダーに「訳」ボタンを出し、ローカル LLM の訳文と原文を切り替える。
// 訳すのは、全画面 TUI の最終応答があればそれ、無ければ端末の画面の文字。
// 画面は動き続けるので、訳文はボタンを押した時点のものに固定し、
// 内容が変わったら「訳し直す」を出す(2.5 秒ごとに訳し直すと GPU を占有するため)。
(() => {
  const STR = {
    en: {
      "translate.show": "Show translation (local LLM)",
      "translate.original": "Show original",
      "translate.label": "Translation (local LLM)",
      "translate.loading": "Translating…",
      "translate.failed": "Translation failed: {msg}",
      "translate.stale": "content changed · click to translate again",
      "translate.auto": "Translate long English text in advance (switches instantly)",
      "translate.ready": "Translation ready",
    },
    ja: {
      "translate.show": "翻訳を表示（ローカル LLM）",
      "translate.original": "原文を表示",
      "translate.label": "翻訳（ローカル LLM）",
      "translate.loading": "翻訳中…",
      "translate.failed": "翻訳に失敗しました: {msg}",
      "translate.stale": "内容が更新されました · クリックで訳し直す",
      "translate.auto": "英語の長文を先に訳しておく（押すとすぐ切り替わる）",
      "translate.ready": "訳文あり",
    },
  };
  // 本体の辞書に足して、言語の切り替えにも追従させる
  for (const [lang, dict] of Object.entries(STR)) if (STRINGS[lang]) Object.assign(STRINGS[lang], dict);

  const CSS = `
  .tr-btn { font-size: 12px; font-weight: 600; }
  .tr-btn.active { color: var(--accent); }
  .tr-view { position: absolute; inset: 0; overflow-y: auto; background: var(--panel); padding: 4px 10px 8px; font-size: 12px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; z-index: 1; }
  .tr-view .tr-label { font-size: 10px; color: #9aa4b2; margin-bottom: 2px; position: sticky; top: 0; background: var(--panel); }
  .tr-view .tr-redo { color: var(--accent); cursor: pointer; }
  .tr-view .tr-msg { color: var(--dim); }
  .tr-view .tr-err { color: #f85149; }
  .tr-view pre.md-code { background: #010409; border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; overflow-x: auto; }
  .card.translated .card-reply { display: none !important; }
  .card.translated .screen-wrap { display: flex !important; }
  #detail-head .tr-btn { font-size: 13px; }
  .entry.tr-entry { position: relative; }
  .tr-entry-btn { position: absolute; top: 4px; right: 6px; font-size: 12px; font-weight: 600; opacity: .55; }
  .entry.tr-entry:hover .tr-entry-btn, .tr-entry-btn.active { opacity: 1; }
  .tr-entry-btn.active { color: var(--accent); }
  .tr-entry-label { font-size: 10px; color: #9aa4b2; margin-bottom: 2px; }
  .tr-entry-body .tr-msg { color: var(--dim); }
  .tr-entry-body .tr-err { color: #f85149; }
  .tr-btn.ready::after, .tr-entry-btn.ready::after { content: "•"; color: var(--accent); margin-left: 1px; }
  .tr-entry-btn.ready { opacity: .85; }`;

  const state = new Map();   // カードの key -> { on, src, md, text, err, loading }
  const cache = new Map();   // 原文 -> 訳文

  function stripAnsi(s) {
    return String(s ?? "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
      .replace(/\x1b[@-_]/g, "");
  }

  // 文章の部分だけを残す。コードブロック・`インラインコード`・URL・パスの英字は数えない
  // (日本語の発言に識別子やパスが混ざっていても、訳す対象にしないため)
  function prose(text) {
    return String(text ?? "")
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/`[^`\n]*`/g, " ")
      .replace(/\bhttps?:\/\/\S+/g, " ")
      .replace(/(^|\s)[~.]?\/?[\w.-]+(\/[\w.-]+)+\/?/g, " ");
  }
  function englishWords(text) {
    return (prose(text).match(/\b[A-Za-z][A-Za-z'’-]+\b/g) || []).length;
  }
  // 文章の中で英字が占める割合(英字 ÷ (英字 + かな・漢字))と、その文字数
  function englishShare(text) {
    const p = prose(text);
    const latin = (p.match(/[A-Za-z]/g) || []).length;
    const cjk = (p.match(/[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/g) || []).length;
    return { share: latin + cjk ? latin / (latin + cjk) : 0, letters: latin + cjk };
  }
  // 長文なら英語が 3 割ほどでも訳す(日本語の説明に英文の引用やログが混ざった発言など)
  const LONG_LETTERS = 300, LONG_MIN_SHARE = 0.3;
  function longMixed(text) {
    const { share, letters } = englishShare(text);
    return letters >= LONG_LETTERS && share >= LONG_MIN_SHARE;
  }
  // 会話ログで「訳」ボタンを出す英単語数
  const BUTTON_MIN_WORDS = 5;

  function isMostlyEnglish(text, minLatin = 40) {
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    const cjk = (text.match(/[぀-ヿ㐀-鿿ｦ-ﾟ]/g) || []).length;
    return latin >= minLatin && cjk * 10 < latin;
  }

  function sourceOf(s) {
    if (s?.reply) return { src: s.reply, md: true };
    return { src: stripAnsi(s?.screen ?? "").replace(/[ \t]+$/gm, "").trim(), md: false };
  }

  // ボタンと表示欄は、初めて描くときに足す(本体の buildCard には手を入れない)
  function ensureParts(el) {
    let btn = el.querySelector(".tr-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.className = "jump-btn tr-btn";
      btn.style.display = "none";
      btn.onclick = (e) => { e.stopPropagation(); toggle(el); };
      // カードはピンの左、詳細画面(分割表示の右側も同じ)はジャンプの左に置く
      const head = el.querySelector(".card-head, #detail-head");
      const anchor = head?.querySelector(".pin-btn, #d-jump");
      if (anchor) anchor.before(btn); else head?.appendChild(btn);
    }
    let view = el.querySelector(".tr-view");
    if (!view) {
      view = document.createElement("div");
      view.className = "tr-view";
      view.style.display = "none";
      el.querySelector(".screen-wrap")?.appendChild(view);
    }
    return { btn, view };
  }

  async function request(el, st) {
    const hit = cache.get(st.src);
    if (hit !== undefined) { st.text = hit; st.err = ""; paint(el); return; }
    st.loading = true; st.err = ""; paint(el);
    const src = st.src;
    try {
      const out = await translateText(src);
      if (st.src === src) st.text = out;
    } catch (e) {
      if (st.src === src) st.err = String(e?.name === "AbortError" ? "timeout" : e?.message ?? e);
    } finally {
      if (st.src === src) st.loading = false;
      paint(el);
    }
  }

  function toggle(el) {
    const key = el.dataset.key;
    let st = state.get(key);
    if (st?.on) { st.on = false; paint(el); return; }
    const { src, md } = sourceOf(el._trSession);
    if (!src) return;
    if (!st || st.src !== src) { st = { on: true, src, md, text: null, err: "", loading: false }; state.set(key, st); }
    st.on = true;
    if (st.text == null && !st.loading) request(el, st);
    else paint(el);
  }

  function paint(el) {
    const st = state.get(el.dataset.key);
    const { btn, view } = ensureParts(el);
    const on = !!st?.on;
    el.classList.toggle("translated", on);
    btn.textContent = on ? "原" : "訳";
    btn.title = t(on ? "translate.original" : "translate.show");
    btn.classList.toggle("active", on);
    btn.classList.toggle("ready", !on && cache.has(sourceOf(el._trSession).src));
    if (!on) { view.style.display = "none"; view.dataset.sig = ""; return; }
    view.style.display = "";
    const stale = el._trSrc !== undefined && el._trSrc !== st.src;
    const body = st.loading ? `<div class="tr-msg">${esc(t("translate.loading"))}</div>`
      : st.err ? `<div class="tr-msg tr-err">${esc(t("translate.failed", { msg: st.err }))}</div>`
      : st.md ? renderMarkdown(maskText(st.text ?? "")) : esc(maskText(st.text ?? ""));
    const sig = [st.loading, st.err, st.text, stale, isMasked(), getLang()].join("\u0000");
    if (view.dataset.sig === sig) return;
    view.dataset.sig = sig;
    view.innerHTML = `<div class="tr-label">${esc(t("translate.label"))}` +
      (stale && !st.loading ? `<span class="tr-redo"> · ${esc(t("translate.stale"))}</span>` : "") +
      `</div><div class="tr-body">${body}</div>`;
    const redo = view.querySelector(".tr-redo");
    if (redo) redo.onclick = (e) => {
      e.stopPropagation();
      Object.assign(st, sourceOf(el._trSession), { text: null, err: "" });
      request(el, st);
    };
  }

  // ---- 詳細画面(分割表示の右側)の会話ログ: 英語の応答ごとに「訳」を付ける ----
  // 本体はログを丸ごと描き直すので、訳したかどうかは応答の本文ごとに覚えておき、
  // 描き直しのたびに付け直す(訳文はキャッシュから即座に出る)
  const entryOn = new Set();      // 訳文を表示中の発言(本文)
  const entryPending = new Map(); // 本文 -> 訳している最中の Promise

  // 訳文を取る唯一の入口。押したとき・先読みのどちらもここを通り、同じ文を二重に送らない
  function translateText(src) {
    const hit = cache.get(src);
    if (hit !== undefined) return Promise.resolve(hit);
    let p = entryPending.get(src);
    if (!p) {
      p = api("/api/translate", { text: src }, 180000).then(r => {
        if (r.error) throw new Error(r.error);
        cache.set(src, r.text);
        if (cache.size > 300) cache.delete(cache.keys().next().value);
        markReady(src);
        return r.text;
      }).finally(() => entryPending.delete(src));
      entryPending.set(src, p);
    }
    return p;
  }

  // 訳し終えた文のボタンに印を付ける(押せばすぐ出ることが分かるように)
  function markReady(src) {
    document.querySelectorAll(".tr-entry-btn").forEach(b => {
      if (b._trText === src && !b.classList.contains("active")) b.classList.add("ready");
    });
    document.querySelectorAll(".tr-btn").forEach(b => {
      const el = b.closest(".card, #detail");
      if (el && sourceOf(el._trSession).src === src && !b.classList.contains("active")) b.classList.add("ready");
    });
  }

  // ---- 先読み ----
  // 一定以上の長さで英語の割合が高い文は、押される前に訳しておく。ローカルの GPU 1 枚を
  // 想定して 1 件ずつ順に送り、タブが裏にある間は止める。新しい発言を優先する
  let autoOn = false, autoMinWords = 15;
  const PREFETCH_MAX = 30;
  const queue = [];          // 末尾ほど新しい
  let pumping = false;

  function shouldPrefetch(text) {
    // 割合ではなく、英単語が一定数以上あるもの(日本語の中に英文が混ざっている発言も含む)
    return autoOn && typeof text === "string" && (englishWords(text) >= autoMinWords || longMixed(text));
  }
  function enqueue(src) {
    if (!shouldPrefetch(src) || cache.has(src) || entryPending.has(src)) return;
    const i = queue.indexOf(src);
    if (i >= 0) queue.splice(i, 1);
    queue.push(src);
    while (queue.length > PREFETCH_MAX) queue.shift();
    pump();
  }
  async function pump() {
    if (pumping || !autoOn) return;
    pumping = true;
    try {
      while (queue.length && !document.hidden) {
        const src = queue.pop();
        if (cache.has(src)) continue;
        try { await translateText(src); } catch { await new Promise(r => setTimeout(r, 5000)); }
      }
    } finally { pumping = false; }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pump(); });

  function paintEntry(el, text) {
    if (!el._trOrig) el._trOrig = el.querySelector(".tr-entry-body")?.innerHTML ?? "";
    const btn = el.querySelector(".tr-entry-btn");
    const body = el.querySelector(".tr-entry-body");
    const on = entryOn.has(text);
    btn.textContent = on ? "原" : "訳";
    btn.title = t(on ? "translate.original" : "translate.show");
    btn.classList.toggle("active", on);
    btn.classList.toggle("ready", !on && cache.has(text));
    if (!on) { body.innerHTML = el._trOrig; return; }
    const hit = cache.get(text);
    if (hit !== undefined) {
      body.innerHTML = `<div class="tr-entry-label">${esc(t("translate.label"))}</div>` + renderMarkdown(maskText(hit));
      return;
    }
    body.innerHTML = `<div class="tr-msg">${esc(t("translate.loading"))}</div>`;
    translateText(text).then(() => {
      if (el.isConnected) paintEntry(el, text);
    }).catch(err => {
      if (!el.isConnected) return;
      body.innerHTML = `<div class="tr-msg tr-err">${esc(t("translate.failed", { msg: String(err?.message ?? err) }))}</div>` + el._trOrig;
      entryOn.delete(text);
      btn.textContent = "訳";
      btn.classList.remove("active");
    });
  }

  function decorateLog(container, entries) {
    const els = container.querySelectorAll(":scope > .entry");
    els.forEach((el, i) => {
      const e = entries[i];
      // 出力(応答)だけでなく入力(user の発言)も対象にする
      if (!e || (e.role !== "assistant" && e.role !== "user") || englishWords(e.text) < BUTTON_MIN_WORDS) return;
      // 本文を包み直して、ボタンと訳文の差し替え先を作る(時刻の表示は本文側に残る)
      const body = document.createElement("div");
      body.className = "tr-entry-body";
      while (el.firstChild) body.appendChild(el.firstChild);
      const btn = document.createElement("button");
      btn.className = "jump-btn tr-entry-btn";
      btn._trText = e.text;
      btn.onclick = (ev) => {
        ev.stopPropagation();
        if (entryOn.has(e.text)) entryOn.delete(e.text); else entryOn.add(e.text);
        paintEntry(el, e.text);
      };
      el.append(btn, body);
      el.classList.add("tr-entry");
      el._trOrig = body.innerHTML;
      if (entryOn.has(e.text)) paintEntry(el, e.text);
      else {
        btn.textContent = "訳"; btn.title = t(cache.has(e.text) ? "translate.ready" : "translate.show");
        btn.classList.toggle("ready", cache.has(e.text));
      }
    });
    // 先読みは新しい発言から(キューの末尾が先に処理される)
    for (const e of entries) if (e && (e.role === "assistant" || e.role === "user")) enqueue(e.text);
  }

  window.agdTranslate = {
    decorateLog,
    init(cfg) {
      const style = document.createElement("style");
      style.textContent = CSS;
      document.head.appendChild(style);
      // 先読みはサーバーで許可されていて、かつ設定画面でオフにしていないとき
      const allowed = cfg?.auto !== false;
      autoMinWords = Number(cfg?.autoMinWords) || 15;
      autoOn = allowed && localStorage.getItem("agd-translate-auto") !== "0";
      // 設定画面の「翻訳」節に切り替えを足す(本体の index.html には手を入れない)
      const host = document.getElementById("settings-translate")?.parentElement;
      if (host && allowed) {
        const label = document.createElement("label");
        label.className = "set-row";
        label.innerHTML = `<input type="checkbox" id="translate-auto"> <span>${esc(t("translate.auto"))}</span>`;
        host.appendChild(label);
        const cb = label.querySelector("input");
        cb.checked = autoOn;
        cb.onchange = () => {
          autoOn = cb.checked;
          localStorage.setItem("agd-translate-auto", autoOn ? "1" : "0");
          if (!autoOn) queue.length = 0; else pump();
        };
      }
    },
    // el はカード、または詳細画面(#detail)。詳細画面は表示するセッションが変わるので key を移す
    render(el, s) {
      if (el.dataset.key !== s.key) el.dataset.key = s.key;
      el._trSession = s;
      const { src } = sourceOf(s);
      el._trSrc = src;
      const { btn } = ensureParts(el);
      if (s.reply) enqueue(s.reply);   // 応答欄は先読みする(端末の画面は動き続けるので対象外)
      const st = state.get(s.key);
      btn.style.display = (st?.on || (src && (isMostlyEnglish(src) || longMixed(src)))) ? "" : "none";
      paint(el);
    },
    // テスト用
    _isMostlyEnglish: isMostlyEnglish,
    _shouldPrefetch: shouldPrefetch,
    _englishWords: englishWords,
    _longMixed: longMixed,
    _stripAnsi: stripAnsi,
  };
})();
