// ==UserScript==
// @name         学习通学习助手（视频 + AI答题）
// @namespace    http://tampermonkey.net/
// @version      2.5.1
// @description  学习通视频自动播放、自动进入下一节，并调用 DeepSeek/豆包网页版自动解析、填写、提交测验
// @match        https://mooc1.chaoxing.com/mycourse/studentstudy*
// @match        https://*.chaoxing.com/*
// @match        https://chat.deepseek.com/*
// @match        https://www.doubao.com/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// ==/UserScript==

(() => {
  "use strict";

  if (window.__CX_VIDEO_HELPER_LOADED__) return;
  window.__CX_VIDEO_HELPER_LOADED__ = true;
  console.log("[学习通视频辅助] 已加载 v2.5.1");

  const panelId = "cx-video-helper-panel";
  const panelAliveKey = "data-cx-alive";
  const panelAliveTimeout = 4000;
  const settingsKey = "cx-video-helper-settings-v5";
  const legacySettingsKey = "cx-video-helper-settings-v4";
  const defaultSettings = {
    autoPlay: true,
    autoNext: true,
    rememberRate: true,
    endedNotice: true,
    soundOn: true,
    playbackRate: 1,
    aiProvider: "deepseek",
    aiAutoSubmit: true,
    aiAutoStart: true
  };
  const minPlaybackRate = 0.25;
  const maxPlaybackRate = 3;
  // 页面上下文可能和脚本沙箱不同，优先在页面原型上做媒体属性接管
  const pageGlobal = typeof unsafeWindow === "undefined" ? window : unsafeWindow;
  // 原生属性描述符：播放器限制倍速/静音时，用来绕过它自己的写入
  const nativePlaybackRate = Object.getOwnPropertyDescriptor(
    pageGlobal.HTMLMediaElement.prototype,
    "playbackRate"
  );
  const nativeDefaultPlaybackRate = Object.getOwnPropertyDescriptor(
    pageGlobal.HTMLMediaElement.prototype,
    "defaultPlaybackRate"
  );
  const nativeMuted = Object.getOwnPropertyDescriptor(
    pageGlobal.HTMLMediaElement.prototype,
    "muted"
  );
  const forcedRates = new WeakMap();
  const soundLocked = new WeakSet();
  const lastVolume = new WeakMap();
  const lastGuardFixAt = new WeakMap();
  const mediaGuardFlag = Symbol.for("cx-video-helper-media-guard");
  const boundVideos = new WeakSet();
  const initializedVideos = new WeakSet();
  const autoPlayStates = new WeakMap();
  const autoNextAttempted = new WeakSet();
  let uiWindow = window;
  let uiDocument = document;
  let settingsLoadWarning = "";
  const settings = loadSettings();
  let host;
  let shadow;
  let statusElement;
  let playButton;
  let launcher;
  let playerTab;
  let quizTab;
  let settingsTab;
  let playerView;
  let quizView;
  let settingsView;
  let rateInput;
  let soundButton;
  let soundCheckbox;
  let quizEntryButton;
  let applyRateButton;
  let aiProviderSelect;
  let aiAutoSubmitCheckbox;
  let aiAutoStartCheckbox;
  let aiAutoNextCheckbox;
  let aiStartButton;
  let aiStopButton;
  let aiCopyButton;
  let aiOpenButton;
  let aiLogElement;
  let aiStatusElement;
  let aiRunning = false;
  let aiCancelled = false;
  let aiRunEpoch = 0;
  let autoStartPending = false;
  let quizPanelAutoOpened = false;
  let quizEntryControl = null;
  let lastQuizEntryScan = 0;
  let wasOnQuizPage = false;
  let quizStateCache = { at: 0, value: { active: false, questionCount: 0 } };
  let lastMessage = "";
  let statusTimeout;
  let hasBlockedAutoPlay = false;

  try {
    uiWindow = window.top;
    uiDocument = uiWindow.document;
  } catch (error) {
    console.warn("[学习通视频辅助] 无法访问顶层页面，将在当前 frame 中显示控制面板。", error);
  }

  function loadSettings() {
    try {
      const stored = localStorage.getItem(settingsKey);
      const migrating = stored === null;
      const settingsText = migrating
        ? localStorage.getItem(legacySettingsKey)
        : stored;
      if (settingsText === null) {
        return { ...defaultSettings };
      }

      const parsed = JSON.parse(settingsText);
      if (!parsed || typeof parsed !== "object") {
        throw new Error("设置内容不是对象");
      }

      const loadedSettings = {
        autoPlay: migrating || parsed.autoPlay === true,
        autoNext: migrating || parsed.autoNext === true,
        rememberRate: parsed.rememberRate !== false,
        endedNotice: parsed.endedNotice !== false,
        soundOn: parsed.soundOn !== false,
        playbackRate: Number.isFinite(parsed.playbackRate) &&
          parsed.playbackRate >= minPlaybackRate &&
          parsed.playbackRate <= maxPlaybackRate
          ? parsed.playbackRate
          : defaultSettings.playbackRate,
        aiProvider: parsed.aiProvider === "doubao" ? "doubao" : "deepseek",
        aiAutoSubmit: migrating || parsed.aiAutoSubmit === true,
        aiAutoStart: migrating || parsed.aiAutoStart === true
      };
      if (migrating) {
        localStorage.setItem(settingsKey, JSON.stringify(loadedSettings));
      }
      return loadedSettings;
    } catch (error) {
      console.error("[学习通视频辅助] 读取设置失败，使用默认设置。", error);
      settingsLoadWarning = "读取设置失败，已使用默认设置";
      return { ...defaultSettings };
    }
  }

  function saveSettings() {
    try {
      const savedSettings = {
        ...settings,
        playbackRate: settings.rememberRate
          ? settings.playbackRate
          : defaultSettings.playbackRate
      };
      localStorage.setItem(settingsKey, JSON.stringify(savedSettings));
      return true;
    } catch (error) {
      console.error("[学习通视频辅助] 保存设置失败。", error);
      setStatus("设置保存失败，可能是浏览器存储不可用");
      return false;
    }
  }

  function findVideo() {
    const videos = [...document.querySelectorAll("video")];
    const visibleVideos = videos.filter((video) => video.getClientRects().length > 0);
    const candidates = visibleVideos.length > 0 ? visibleVideos : videos;

    return (
      candidates.find((video) => !video.paused && !video.ended) ??
      candidates.sort((left, right) => {
        const leftRect = left.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        return rightRect.width * rightRect.height - leftRect.width * leftRect.height;
      })[0]
    );
  }

  const quizQuestionSelector = [
    ".questionLi",
    ".TiMu",
    ".singleQuesId",
    "[data-question-id]",
    ".exam-question",
    ".question-item"
  ].join(",");

  const quizWrapperSelector = ".questionWrap";

  const quizAnswerSelector = [
    "input[name^='answer']",
    "textarea[name^='answer']",
    ".answerInput",
    ".answer-textarea"
  ].join(",");

  function isQuizUrl(href) {
    if (!href) {
      return false;
    }

    try {
      const url = new URL(href, uiWindow.location.href);
      const path = url.pathname.toLowerCase();
      return (
        path.includes("/work/dohomework") ||
        path.includes("/work/dowork") ||
        path.includes("/work/selectworkquestion") ||
        path.includes("/work/viewwork") ||
        path.includes("/mooc-ans/mooc2/work/") ||
        path.includes("/mooc-ans/work/") ||
        /(?:^|\/)exam\/test(?:\/|$)/.test(path)
      );
    } catch (error) {
      return /\/work\/(?:doHomeWork|doWork|selectWorkQuestion|viewWork)|\/mooc-ans\/(?:mooc2\/)?work\/|\/exam\/test(?:\/|\?|$)/i.test(href);
    }
  }

  function countQuestionsInDocument(doc) {
    const questionItems = doc.querySelectorAll(".questionLi");
    if (questionItems.length > 0) {
      return questionItems.length;
    }

    const tiMuItems = doc.querySelectorAll(".TiMu");
    if (tiMuItems.length > 0) {
      return tiMuItems.length;
    }

    const specificItems = doc.querySelectorAll(quizQuestionSelector);
    if (specificItems.length > 0) {
      return specificItems.length;
    }

    return doc.querySelectorAll(quizWrapperSelector).length;
  }

  function collectQuizDocuments(rootDoc, documents, seen) {
    if (!rootDoc || seen.has(rootDoc)) {
      return;
    }

    seen.add(rootDoc);
    documents.push(rootDoc);

    let frames;
    try {
      frames = rootDoc.querySelectorAll("iframe, frame");
    } catch (error) {
      return;
    }

    for (const frame of frames) {
      if (isQuizUrl(frame.src)) {
        documents.urlMatched = true;
      }

      try {
        const frameDoc = frame.contentDocument;
        if (frameDoc) {
          collectQuizDocuments(frameDoc, documents, seen);
        }
      } catch (error) {
        // 跨域测验 iframe 只能通过 src 判断，不能读取内部 DOM。
      }
    }
  }

  function detectQuizState(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && now - quizStateCache.at < 500) {
      return quizStateCache.value;
    }

    const documents = [];
    documents.urlMatched = false;
    const seen = new Set();

    collectQuizDocuments(uiDocument, documents, seen);
    if (document !== uiDocument) {
      collectQuizDocuments(document, documents, seen);
    }

    let questionCount = 0;
    let hasAnswerControl = false;
    let urlMatched = documents.urlMatched;

    for (const doc of documents) {
      try {
        if (isQuizUrl(doc.location && doc.location.href)) {
          urlMatched = true;
        }
        questionCount += countQuestionsInDocument(doc);
        if (doc.querySelector(quizAnswerSelector)) {
          hasAnswerControl = true;
        }
      } catch (error) {
        // 个别跨域文档无法访问时忽略，URL 匹配仍可生效。
      }
    }

    const active = urlMatched || questionCount > 0 || hasAnswerControl;
    const state = { active, questionCount, urlMatched, hasAnswerControl };
    quizStateCache = { at: now, value: state };
    return state;
  }

  // 视频页上出现的「去作答」入口（不同课程模板措辞略有差异）
  function findQuizEntryControl() {
    const entryLabels = new Set([
      "去作答",
      "去答题",
      "开始答题",
      "立即答题",
      "去做题",
      "进入测验",
      "打开测验"
    ]);
    const documents = new Set([uiDocument, document]);
    const matches = new Set();

    for (const currentDocument of documents) {
      const controls = currentDocument.querySelectorAll("a, button, [role='button']");
      for (const control of controls) {
        const view = control.ownerDocument.defaultView;
        const style = view.getComputedStyle(control);
        const rect = control.getBoundingClientRect();
        if (
          control.disabled ||
          control.getAttribute("aria-disabled") === "true" ||
          control.closest("form") ||
          !control.isConnected ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0 ||
          rect.width === 0 ||
          rect.height === 0
        ) {
          continue;
        }

        const label = (control.textContent || "").replace(/\s+/g, "").trim();
        if (entryLabels.has(label)) {
          matches.add(control);
        }
      }
    }

    return matches.size === 1 ? [...matches][0] : null;
  }

  const NEXT_CHAPTER_LABELS = new Set(["下一章", "下一章节", "下一个章节", "下一讲"]);

  function findNextLessonControl(extraDocument) {
    const nextLabels = new Set([
      "下一节",
      "下一课",
      "下一视频",
      "下一个视频",
      "下一章节",
      "下一章"
    ]);
    const documents = new Set([uiDocument, document]);
    if (extraDocument) {
      documents.add(extraDocument);
    }
    const chapterMatches = new Set();
    const matches = new Set();

    for (const currentDocument of documents) {
      const controls = currentDocument.querySelectorAll("a, button, [role='button']");
      for (const control of controls) {
        const view = control.ownerDocument.defaultView;
        const style = view.getComputedStyle(control);
        const rect = control.getBoundingClientRect();
        if (
          control.disabled ||
          control.getAttribute("aria-disabled") === "true" ||
          control.closest("form") ||
          !control.isConnected ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0 ||
          rect.width === 0 ||
          rect.height === 0
        ) {
          continue;
        }

        const labels = [
          control.textContent,
          control.getAttribute("aria-label"),
          control.getAttribute("title")
        ].map((label) => (label || "").replace(/\s+/g, "").trim());
        const isChapter = labels.some((label) => NEXT_CHAPTER_LABELS.has(label));
        const isNext = labels.some(
          (label) =>
            nextLabels.has(label) ||
            [...nextLabels].some((nextLabel) => label === `进入${nextLabel}`)
        );
        if (isChapter) {
          chapterMatches.add(control);
        } else if (isNext) {
          matches.add(control);
        }
      }
    }

    if (chapterMatches.size === 1) {
      return { control: [...chapterMatches][0], ambiguous: false, chapter: true };
    }
    if (chapterMatches.size > 1) {
      return { control: null, ambiguous: true };
    }

    if (matches.size === 1) {
      return { control: [...matches][0], ambiguous: false };
    }

    // 没有唯一的“下一节”按钮时，直接点左侧课程目录里的下一个章节节点
    const catalogControl = findCatalogNextControl(documents);
    if (catalogControl) {
      return { control: catalogControl, ambiguous: false, catalog: true };
    }

    if (matches.size === 0) {
      const fallback = findNextLessonFallback(documents);
      if (fallback) {
        return { control: fallback, ambiguous: false };
      }
    }

    return {
      control: null,
      ambiguous: matches.size > 1
    };
  }

  // 从左侧课程目录里找“当前节点之后”的下一章节节点，作为按钮缺失时的兜底
  function findCatalogNextControl(documents) {
    const selectors = [".posCatalog_select", ".chapter_item", ".catalog_item"];
    for (const doc of documents) {
      let nodes = [];
      for (const selector of selectors) {
        try {
          nodes = [...doc.querySelectorAll(selector)].filter(isVisibleIn);
        } catch (error) {
          nodes = [];
        }
        if (nodes.length >= 2) break;
      }
      if (nodes.length < 2) continue;

      let chapterId = "";
      try {
        const params = new URL(doc.location.href).searchParams;
        chapterId =
          params.get("chapterId") ||
          params.get("knowledgeId") ||
          params.get("knowledgeid") ||
          "";
      } catch (error) {
        chapterId = "";
      }

      let index = nodes.findIndex((node) => {
        const className = String(node.className || "");
        if (/(^|\s)(active|current|selected)(\s|$)/.test(className)) return true;
        if (node.getAttribute("aria-current")) return true;
        return false;
      });

      if (index === -1 && chapterId) {
        index = nodes.findIndex((node) => {
          const attr =
            node.getAttribute("data-chapterid") ||
            node.getAttribute("chapterid") ||
            node.getAttribute("data-chapter-id");
          if (attr === chapterId) return true;
          const link = node.querySelector("a[href]");
          return !!(link && link.href.includes(chapterId));
        });
      }

      if (index === -1 || index >= nodes.length - 1) continue;

      for (let i = index + 1; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (!isVisibleIn(node)) continue;
        return node.matches("a") ? node : node.querySelector("a[href]") || node;
      }
    }
    return null;
  }

  // 学习通课程页常见的“下一节”控件 id，作为文字匹配失败时的兜底
  function findNextLessonFallback(documents) {
    for (const doc of documents) {
      const control = doc.querySelector("#prevNextFocusNext");
      if (!control || !control.isConnected) continue;
      if (control.disabled || control.getAttribute("aria-disabled") === "true") continue;
      if (control.closest("form")) continue;
      const view = control.ownerDocument.defaultView;
      const style = view.getComputedStyle(control);
      const rect = control.getBoundingClientRect();
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0 ||
        rect.width === 0 ||
        rect.height === 0
      ) {
        continue;
      }
      return control;
    }
    return null;
  }

  function advanceAfterVideo(video) {
    if (!settings.autoNext || autoNextAttempted.has(video)) {
      return;
    }

    autoNextAttempted.add(video);
    window.setTimeout(async () => {
      if (!settings.autoNext || !video.isConnected || !video.ended) {
        return;
      }

      // 视频结束后先给「去作答」入口一点时间出现，避免直接跳走漏掉章节测验
      let quizEntry = findQuizEntryControl();
      const quizDeadline = Date.now() + 3000;
      while (!quizEntry && Date.now() < quizDeadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        if (!video.isConnected || !settings.autoNext) {
          return;
        }
        quizEntry = findQuizEntryControl();
      }

      if (quizEntry) {
        aiStoreSet(AI_STORE.completed, null);
        setStatus("视频已结束，正在打开章节测验");
        quizEntry.click();
        return;
      }

      const result = findNextLessonControl();
      if (result.ambiguous) {
        setStatus("找到多个下一节控件，请手动选择");
        return;
      }
      if (!result.control) {
        setStatus("未找到可见的下一节控件，请手动切换");
        return;
      }

      aiStoreSet(AI_STORE.completed, null);
      setStatus("视频已结束，正在进入下一节");
      result.control.click();
    }, 700);
  }

  function getVideoBounds(video) {
    if (!video) {
      return null;
    }

    const rect = video.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    let view = video.ownerDocument.defaultView;

    try {
      while (view && view !== uiWindow) {
        const frame = view.frameElement;
        if (!frame) {
          return null;
        }

        const frameRect = frame.getBoundingClientRect();
        left += frameRect.left + frame.clientLeft;
        top += frameRect.top + frame.clientTop;
        view = frame.ownerDocument.defaultView;
      }
    } catch (error) {
      console.warn("[学习通视频辅助] 无法读取视频在顶层页面中的位置。", error);
      return null;
    }

    const bounds = {
      left,
      top,
      right: left + rect.width,
      bottom: top + rect.height
    };
    if (
      bounds.right <= 0 ||
      bounds.bottom <= 0 ||
      bounds.left >= uiWindow.innerWidth ||
      bounds.top >= uiWindow.innerHeight
    ) {
      return null;
    }
    return bounds;
  }

  function setStatus(message, duration = 3000) {
    lastMessage = message;
    if (statusElement) {
      statusElement.textContent = message;
    }
    window.clearTimeout(statusTimeout);
    if (duration > 0) {
      statusTimeout = window.setTimeout(() => {
        if (lastMessage === message) {
          clearStatusMessage();
        }
      }, duration);
    }
  }

  function clearStatusMessage() {
    window.clearTimeout(statusTimeout);
    lastMessage = "";
    updatePanel();
  }

  /* ==================== AI 答题：页面间通信与模型调用 ==================== */

  const AI_STORE = {
    request: "cxai:request",
    reply: "cxai:reply",
    heartbeat: "cxai:heartbeat",
    completed: "cxai:task-completed"
  };
  const AI_REQUEST_TTL = 10 * 60 * 1000;
  const AI_BATCH_SIZE = 6;
  const AI_URLS = {
    deepseek: "https://chat.deepseek.com/",
    doubao: "https://www.doubao.com/chat/"
  };
  const AI_NAME = { deepseek: "DeepSeek", doubao: "豆包" };
  const TYPE_NAMES = {
    single: "单选题",
    multi: "多选题",
    judge: "判断题",
    fill: "填空题",
    short: "简答题",
    unknown: "题目"
  };
  const AI_QUESTION_SELECTORS = [".questionLi", ".TiMu", ".question-item", "[data-question-id]"];
  const AI_REPLY_SELECTORS = [
    ".ds-markdown",
    "[data-testid='message_text_content']",
    "[class*='flow-markdown-body']",
    "[class*='markdown-body']",
    "[class*='flow-markdown']"
  ];
  const AI_CONFIRM_SELECTORS = [
    ".layui-layer-btn0",
    ".layui-layer .layui-layer-btn0",
    ".dialog-btn",
    ".btn-ok",
    ".confirm-btn",
    "#popok",
    ".pop_ok",
    ".el-message-box__btns .el-button--primary"
  ];

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function norm(text) {
    return String(text == null ? "" : text)
      .replace(/\u00a0/g, " ")
      .replace(/[\s\u3000]+/g, " ")
      .trim();
  }

  function chunk(list, size) {
    const result = [];
    for (let index = 0; index < list.length; index += size) {
      result.push(list.slice(index, index + size));
    }
    return result;
  }

  function digitsOf(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function aiHasStorage() {
    return typeof GM_setValue === "function" && typeof GM_getValue === "function";
  }

  function aiStoreGet(key, fallback) {
    try {
      if (aiHasStorage()) {
        const value = GM_getValue(key);
        return value === undefined || value === null ? fallback : value;
      }
    } catch (error) {
      // ignore
    }
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function aiStoreSet(key, value) {
    try {
      if (aiHasStorage()) {
        GM_setValue(key, value);
        return;
      }
    } catch (error) {
      // ignore
    }
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      // ignore
    }
  }

  function isVisibleIn(el) {
    if (!el || !el.isConnected) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!view) return false;
    const style = view.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function aiLog(message, kind) {
    console.log("[学习通AI答题]", message);
    if (!aiLogElement) return;
    const line = document.createElement("div");
    if (kind === "err") line.className = "err";
    else if (kind === "ok") line.className = "ok";
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    line.textContent = `[${time}] ${message}`;
    aiLogElement.appendChild(line);
    aiLogElement.scrollTop = aiLogElement.scrollHeight;
    while (aiLogElement.childElementCount > 120) {
      aiLogElement.removeChild(aiLogElement.firstElementChild);
    }
  }

  function setAiStatus(message) {
    if (aiStatusElement) {
      aiStatusElement.textContent = message;
    }
  }

  function syncAiSettings() {
    if (!aiProviderSelect) return;
    aiProviderSelect.value = settings.aiProvider;
    aiAutoSubmitCheckbox.checked = settings.aiAutoSubmit;
    aiAutoStartCheckbox.checked = settings.aiAutoStart;
    aiAutoNextCheckbox.checked = settings.autoNext;
  }

  function syncSettingCheckboxes() {
    if (!shadow) return;
    shadow.querySelectorAll("[data-setting]").forEach((checkbox) => {
      checkbox.checked = !!settings[checkbox.dataset.setting];
    });
  }

  function updateAiQuizStatus(quiz) {
    if (!aiStatusElement) return;
    if (quiz && quiz.active) {
      setAiStatus(
        quiz.questionCount > 0
          ? `当前测验：检测到 ${quiz.questionCount} 道题${aiRunning ? " · AI 作答中…" : ""}`
          : "当前是测验/作业页，等待题目加载…"
      );
    } else {
      setAiStatus("当前不是测验页，打开测验后这里会显示题目状态");
    }
  }

  function openQuizTabInPanel() {
    if (!shadow) return;
    const popup = shadow.querySelector(".popup");
    if (popup && popup.hidden) {
      popup.hidden = false;
      launcher?.setAttribute("aria-expanded", "true");
    }
    if (quizTab) {
      quizTab.click();
    }
    updatePopupPlacement();
  }

  function quizLooksSubmitted() {
    if (/\/work\/(?:viewwork|view|report|viewresult)/i.test(location.pathname)) {
      return true;
    }
    const docs = getQuizDocuments();
    if (findSubmitButton(docs)) {
      return false;
    }
    return docs.some((doc) => {
      if (!doc.body) return false;
      return /提交成功|已提交|答题完成|本次得分|查看成绩|答案回顾/.test(doc.body.innerText || "");
    });
  }

  async function autoStartQuiz() {
    if (autoStartPending || aiRunning || !settings.aiAutoStart) return;
    if (!detectQuizState().active) return;
    if (quizLooksSubmitted()) {
      aiLog("当前页面看起来已经提交，跳过自动答题");
      return;
    }

    autoStartPending = true;
    try {
      let found = pickQuestions(getQuizDocuments());
      if (!found) {
        aiLog("等待题目加载…");
        const deadline = Date.now() + 20000;
        while (!found && Date.now() < deadline) {
          await sleep(800);
          found = pickQuestions(getQuizDocuments());
        }
      }
      if (!found) {
        setAiStatus("未识别到题目");
        aiLog("未识别到题目：请确认已进入具体测验/作业页", "err");
        return;
      }
      if (!aiRunning) {
        void runAiAnswering();
      }
    } finally {
      autoStartPending = false;
    }
  }

  function maybeAutoStartAi() {
    if (!settings.aiAutoStart || aiRunning) return;
    if (!detectQuizState().active) return;

    const provider = settings.aiProvider;
    const heartbeat = aiStoreGet(AI_STORE.heartbeat, null);
    const fresh = !!(
      heartbeat &&
      heartbeat.provider === provider &&
      Date.now() - heartbeat.at < 8000
    );

    if (fresh && heartbeat.ready) {
      aiLog("AI 窗口已就绪，自动开始答题");
      void autoStartQuiz();
      return;
    }

    if (!fresh) {
      if (!openAiWindow(provider)) {
        aiLog("请点击“打开AI窗口”登录，登录后会自动开始答题", "err");
        return;
      }
    }

    aiLog("等待 AI 窗口就绪，之后自动开始答题…");
    const epoch = aiRunEpoch;
    window.setTimeout(async () => {
      if (aiRunning || !detectQuizState().active) return;
      if (await waitAiReady(provider, 45000)) {
        if (aiRunEpoch !== epoch) return;
        if (!aiRunning && detectQuizState().active) {
          aiLog("AI 窗口已就绪，自动开始答题");
          void autoStartQuiz();
        }
      } else {
        aiLog("AI 窗口未就绪：登录后点击“开始AI答题”", "err");
      }
    }, 1200);
  }

  function openAiWindow(provider) {
    const win = window.open(AI_URLS[provider], `cxai-${provider}`, "popup=yes,width=560,height=820");
    if (!win) {
      aiLog(`弹窗被拦截：请允许本站弹窗，或手动打开 ${AI_URLS[provider]}`, "err");
      return null;
    }
    aiLog(`已打开 ${AI_NAME[provider]} 窗口，如未登录请先登录`);
    return win;
  }

  function ensureAiWindow(provider) {
    const heartbeat = aiStoreGet(AI_STORE.heartbeat, null);
    const fresh = !!(
      heartbeat &&
      heartbeat.provider === provider &&
      Date.now() - heartbeat.at < 8000
    );
    if (fresh) {
      aiLog(`${AI_NAME[provider]} 窗口已在运行`);
      return true;
    }
    return !!openAiWindow(provider);
  }

  async function waitAiReady(provider, timeoutMs) {
    const start = Date.now();
    let lastNote = 0;
    while (Date.now() - start < timeoutMs) {
      if (aiCancelled) return false;
      const heartbeat = aiStoreGet(AI_STORE.heartbeat, null);
      const fresh = !!(heartbeat && heartbeat.provider === provider && Date.now() - heartbeat.at < 8000);
      if (fresh && heartbeat.ready) return true;
      if (Date.now() - lastNote > 6000) {
        lastNote = Date.now();
        aiLog(fresh ? "AI 页面已连上，但未检测到输入框（可能未登录）…" : "等待 AI 页面加载/连接…");
      }
      await sleep(700);
    }
    return false;
  }

  function askAi(prompt, provider, timeoutMs = 300000) {
    const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    aiStoreSet(AI_STORE.request, { id, provider, prompt, createdAt: Date.now() });

    const start = Date.now();
    let lastNote = 0;
    return new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (aiCancelled) {
          clearInterval(timer);
          reject(new Error("已停止"));
          return;
        }
        const reply = aiStoreGet(AI_STORE.reply, null);
        if (reply && reply.id === id) {
          clearInterval(timer);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.text || "");
          return;
        }
        if (Date.now() - start > timeoutMs) {
          clearInterval(timer);
          reject(new Error("等待 AI 回复超时（300 秒）"));
          return;
        }
        if (Date.now() - lastNote > 20000) {
          lastNote = Date.now();
          aiLog(`等待回复…（${Math.round((Date.now() - start) / 1000)} 秒）`);
        }
      }, 900);
    });
  }

  /* ---------------------- 学习通题目解析与填写 ---------------------- */

  function getQuizDocuments() {
    const documents = [];
    const seen = new Set();
    collectQuizDocuments(uiDocument, documents, seen);
    if (document !== uiDocument) {
      collectQuizDocuments(document, documents, seen);
    }
    return documents;
  }

  function getQuestionItems(doc) {
    for (const selector of AI_QUESTION_SELECTORS) {
      let nodes = [];
      try {
        nodes = [...doc.querySelectorAll(selector)];
      } catch (error) {
        continue;
      }
      nodes = nodes.filter((node) => node.getClientRects().length > 0);
      if (nodes.length) return nodes;
    }
    return [];
  }

  function parseQuestions(doc) {
    return getQuestionItems(doc).map((item, index) => parseQuestion(item, index));
  }

  function parseQuestion(item, index) {
    const options = collectOptions(item);
    let type = detectQuestionType(item);
    if (
      type === "single" &&
      options.length &&
      options.every((option) => /^(对|错|正确|错误|√|✓|×|✕|是|否|T|F)$/i.test(norm(option.text)))
    ) {
      type = "judge";
    }

    const stemEl = item.querySelector(
      ".Zy_TItle .fl, .Zy_TItle, .mark_name, .q-head, .question-title, .questionTitle, h3"
    );
    const blanks = collectBlanks(item);
    const shortInput = type === "short" ? findShortInput(item) : null;

    return {
      index,
      type,
      stem: cleanQuestionStem(stemEl ? stemEl.innerText : item.innerText),
      options,
      blanks,
      blankCount: blanks.length,
      shortInput,
      element: item
    };
  }

  function detectQuestionType(item) {
    const hint = norm(
      [
        item.querySelector(".mark_name")?.innerText,
        item.querySelector(".Zy_TItle")?.innerText,
        item.querySelector(".q-head")?.innerText,
        item.querySelector(".question-title")?.innerText
      ]
        .filter(Boolean)
        .join(" ")
    );

    if (/多选|不定项/.test(hint)) return "multi";
    if (/判断/.test(hint)) return "judge";
    if (/填空/.test(hint)) return "fill";
    if (/简答|论述|名词解释|计算题|分析题|材料题/.test(hint)) return "short";
    if (/单选/.test(hint)) return "single";

    if (item.querySelector("input[type='checkbox']")) return "multi";
    if (item.querySelector("textarea, [contenteditable='true']")) return "short";
    if (item.querySelector("input[type='radio']")) return "single";
    if (item.querySelector("input[type='text'], input:not([type])")) return "fill";
    return "unknown";
  }

  function cleanQuestionStem(text) {
    return norm(text)
      .replace(/^(?:\d+|[（(]\s*\d+\s*[)）])\s*[.．、)）:：]?\s*/, "")
      .replace(/^【[^】]{0,20}】\s*/, "")
      .replace(
        /^[（(]\s*(?:单选|多选|不定项|判断|填空|简答|论述|名词解释|计算|分析|材料)[题]?\s*[)）]\s*/,
        ""
      )
      .replace(/\s*(?:单选题|多选题|判断题|填空题|简答题|论述题|名词解释|计算题|分析题|材料题)\s*$/, "")
      .trim();
  }

  function collectOptions(item) {
    const inputs = [...item.querySelectorAll("input[type='radio'], input[type='checkbox']")];
    if (!inputs.length) {
      const rows = [...item.querySelectorAll("li")].filter((row) =>
        /^[A-Z][.、．)）]/.test(norm(row.innerText))
      );
      return rows.map((row, index) => {
        const raw = norm(row.innerText);
        const match = raw.match(/^([A-Z])/);
        return {
          input: null,
          letter: match ? match[1] : String.fromCharCode(65 + index),
          text: raw.replace(/^[A-Z][.、．)）:：]?\s*/, "") || raw,
          index,
          row
        };
      });
    }

    return inputs.map((input, index) => {
      const row = input.closest("li, label, .answerBg") || input.parentElement;
      const raw = norm(row ? row.innerText : "");
      const letterMatch = raw.match(/^([A-Z])[.、．)）:：]/);
      const text = raw.replace(/^[A-Z][.、．)）:：]\s*/, "") || raw;
      let letter = String(input.getAttribute("value") || "").trim();
      if (!/^[A-Za-z]$/.test(letter)) {
        letter = letterMatch ? letterMatch[1] : String.fromCharCode(65 + index);
      }
      return { input, letter: letter.toUpperCase(), text, index, row };
    });
  }

  function collectBlanks(item) {
    const inputs = [...item.querySelectorAll("input[type='text'], input:not([type])")].filter(
      (el) => !el.disabled && !el.readOnly && el.getClientRects().length > 0
    );
    if (inputs.length) return inputs;
    return [...item.querySelectorAll("textarea")].filter((el) => !el.disabled && !el.readOnly);
  }

  function findShortInput(item) {
    return item.querySelector("textarea") || item.querySelector("[contenteditable='true']");
  }

  function pickQuestions(documents) {
    for (const doc of documents) {
      const questions = parseQuestions(doc).filter(
        (question) => question.stem && (question.options.length || question.blanks.length || question.shortInput)
      );
      if (questions.length) return { doc, questions };
    }
    return null;
  }

  function buildPrompt(batch) {
    const lines = [];
    lines.push("你是严谨的答题助手。请回答下面的学习通测验题目。");
    lines.push("只输出一个 JSON 数组，不要输出代码块、解释或多余文字。");
    lines.push('数组元素格式：{"i": 题号（本批次内从 1 开始）, "ans": 答案}');
    lines.push("答案格式：");
    lines.push('- 单选题：选项字母，如 "A"');
    lines.push('- 多选题：按字母顺序拼接，如 "ABD"');
    lines.push('- 判断题："对" 或 "错"');
    lines.push('- 填空题：字符串数组，按空格顺序给出每个空的答案，如 ["答案1","答案2"]');
    lines.push("- 简答题：一段简明完整的文字答案");
    lines.push("必须覆盖本批次全部题目。");
    lines.push("");

    batch.forEach((question, index) => {
      lines.push(`【${index + 1}】[${TYPE_NAMES[question.type] || "题目"}] ${question.stem}`);
      if (question.type === "judge") {
        question.options.forEach((option) => lines.push(`- ${option.text}`));
      } else if (question.options.length) {
        question.options.forEach((option) => lines.push(`${option.letter}. ${option.text}`));
      }
      if (question.type === "fill") {
        lines.push(`（本题共 ${Math.max(question.blankCount, 1)} 个空）`);
      }
      lines.push("");
    });

    lines.push("再次强调：只输出 JSON 数组。");
    return lines.join("\n");
  }

  function copyPrompts() {
    const found = pickQuestions(getQuizDocuments());
    if (!found) {
      aiLog("未找到题目", "err");
      return;
    }
    const text = chunk(found.questions, AI_BATCH_SIZE)
      .map((batch) => buildPrompt(batch))
      .join("\n\n-----\n\n");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => aiLog("题目提示词已复制，可粘贴到任意 AI 对话框", "ok"))
        .catch(() => {
          console.warn("[学习通AI答题] 提示词：\n" + text);
          aiLog("复制失败，提示词已输出到控制台", "err");
        });
    } else {
      console.warn("[学习通AI答题] 提示词：\n" + text);
      aiLog("浏览器不支持剪贴板写入，提示词已输出到控制台", "err");
    }
  }

  /* ---------------------- 答案解析与自动填写 ---------------------- */

  function extractJsonArray(text) {
    const source = String(text || "")
      .replace(/```[a-zA-Z]*\s*/g, "")
      .replace(/```/g, "");
    let searchFrom = 0;
    for (;;) {
      const start = source.indexOf("[", searchFrom);
      if (start === -1) return null;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "[") depth += 1;
        if (ch === "]") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end !== -1) {
        try {
          const parsed = JSON.parse(source.slice(start, end + 1));
          if (Array.isArray(parsed)) return parsed;
        } catch (error) {
          // 继续找下一个 [ 候选
        }
      }
      searchFrom = start + 1;
    }
  }

  function parseAiAnswers(text) {
    const list = extractJsonArray(text);
    if (Array.isArray(list) && list.length) {
      return list.map((entry, index) => {
        if (entry && typeof entry === "object") {
          const i = digitsOf(entry.i ?? entry.index ?? entry.n ?? index + 1);
          return {
            i: i && i >= 1 ? i : index + 1,
            ans: entry.ans ?? entry.answer ?? ""
          };
        }
        return { i: index + 1, ans: entry };
      });
    }

    const out = [];
    for (const line of String(text || "").split("\n")) {
      const match = line.match(/^\s*(?:第\s*)?(\d+)\s*(?:题)?\s*[.、:：)）]\s*(.+?)\s*$/);
      if (!match) continue;
      const index = Number(match[1]);
      if (!Number.isFinite(index)) continue;
      out[index - 1] = match[2].replace(/^答案\s*[:：]\s*/, "").trim();
    }
    if (out.some((value) => value !== undefined && value !== null && value !== "")) {
      return out.map((ans, index) => ({ i: index + 1, ans: ans == null ? "" : ans }));
    }
    return null;
  }

  function applyAiAnswers(batch, parsed) {
    const answers = new Map();
    parsed.forEach((entry, position) => {
      if (!entry || typeof entry !== "object") return;
      const i = digitsOf(entry.i);
      const index = i && i >= 1 && i <= batch.length ? i - 1 : position;
      answers.set(index, entry.ans);
    });

    let filled = 0;
    batch.forEach((question, index) => {
      const answer = answers.get(index);
      if (answer === undefined || answer === null) return;
      if (typeof answer === "string" && !answer.trim()) return;
      if (Array.isArray(answer) && !answer.length) return;
      try {
        if (applyAnswer(question, answer)) filled += 1;
        else aiLog(`第 ${question.index + 1} 题未能定位到对应选项`, "err");
      } catch (error) {
        aiLog(`第 ${question.index + 1} 题填写出错：${(error && error.message) || error}`, "err");
      }
    });
    return filled;
  }

  function applyAnswer(question, raw) {
    switch (question.type) {
      case "single":
        return selectSingle(question, raw);
      case "multi":
        return selectMulti(question, raw);
      case "judge":
        return selectJudge(question, raw);
      case "fill":
        return fillBlanks(question, raw);
      case "short":
        return fillShort(question, raw);
      default:
        if (question.options.length) return selectSingle(question, raw);
        if (question.blanks.length) return fillBlanks(question, raw);
        if (question.shortInput) return fillShort(question, raw);
        return false;
    }
  }

  function toLetter(raw) {
    const text = String(raw == null ? "" : raw).trim().toUpperCase();
    const direct = text.match(/^([A-Z])(?:[.、．)）:：\s]|$)/);
    if (direct) return direct[1];
    const embedded = text.match(/(?:答案|选项|选|是)\s*[:：]?\s*([A-Z])\b/);
    if (embedded) return embedded[1];
    return "";
  }

  function selectSingle(question, raw) {
    const letter = toLetter(raw);
    if (letter) {
      const byLetter = question.options.find((option) => option.letter === letter);
      if (byLetter) {
        clickOption(byLetter);
        return true;
      }
      const byIndex = question.options[letter.charCodeAt(0) - 65];
      if (byIndex) {
        clickOption(byIndex);
        return true;
      }
    }
    const target = norm(raw);
    if (target) {
      const byText = question.options.find((option) => {
        const optionText = norm(option.text);
        if (!optionText) return false;
        return optionText === target || optionText.includes(target) || target.includes(optionText);
      });
      if (byText) {
        clickOption(byText);
        return true;
      }
    }
    return false;
  }

  function selectMulti(question, raw) {
    const source = Array.isArray(raw) ? raw.join("") : String(raw);
    const letters = [...new Set((source.toUpperCase().match(/[A-Z]/g) || []))].filter((letter) =>
      question.options.some((option) => option.letter === letter)
    );
    if (letters.length) {
      question.options.forEach((option) => setChecked(option.input, letters.includes(option.letter)));
      return true;
    }
    const tokens = source
      .split(/[、,，;；/|\s]+/)
      .map(norm)
      .filter(Boolean);
    if (!tokens.length) return false;
    const chosen = question.options.filter((option) =>
      tokens.some((token) => {
        const optionText = norm(option.text);
        return optionText && (optionText === token || optionText.includes(token));
      })
    );
    if (!chosen.length) return false;
    question.options.forEach((option) => setChecked(option.input, chosen.includes(option)));
    return true;
  }

  function judgeValue(raw) {
    const text = norm(raw);
    if (!text) return null;
    if (/^(对|正确|是|√|✓|T|TRUE|YES|A)$/i.test(text)) return true;
    if (/^(错|错误|否|×|✕|F|FALSE|NO|B)$/i.test(text)) return false;
    if (/不正确|错误|不对|错|否/.test(text)) return false;
    if (/对|正确|是|√|✓/.test(text)) return true;
    return null;
  }

  function selectJudge(question, raw) {
    const value = judgeValue(raw);
    if (value === null) return selectSingle(question, raw);
    const pattern = value ? /对|正确|是|√|✓|true|yes/i : /错|不正确|错误|否|×|✕|false|no/i;
    let option = question.options.find((item) => pattern.test(norm(item.text)));
    if (!option && question.options.length >= 2) {
      option = question.options[value ? 0 : 1];
    }
    if (!option) return false;
    clickOption(option);
    return true;
  }

  function fillBlanks(question, raw) {
    if (!question.blanks.length) return false;
    let values;
    if (Array.isArray(raw)) {
      values = raw.map((value) => String(value));
    } else {
      const text = String(raw)
        .replace(/^\s*(答案|答)\s*[:：]\s*/, "")
        .trim();
      values =
        question.blanks.length > 1
          ? text.split(/\s*[；;|]\s*|\n+/).filter((value) => value !== "")
          : [text];
    }
    if (question.blanks.length === 1 && values.length > 1) values = [values.join("；")];
    if (!values.length) return false;
    question.blanks.forEach((element, index) => setInputValue(element, values[index] ?? ""));
    return values.some((value) => value && value.trim());
  }

  function fillShort(question, raw) {
    const value = (Array.isArray(raw) ? raw.join("\n") : String(raw)).trim();
    if (!value || !question.shortInput) return false;
    const element = question.shortInput;
    if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") setInputValue(element, value);
    else setEditableValue(element, value);
    return true;
  }

  function setChecked(input, checked) {
    if (!input) return;
    if (input.checked === checked) return;
    input.click();
    if (input.checked === checked) return;
    const label = input.closest("label");
    if (label) {
      label.click();
      if (input.checked === checked) return;
    }
    input.checked = checked;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function clickOption(option) {
    if (!option) return false;
    if (option.input) {
      setChecked(option.input, true);
      return true;
    }
    // 少数模板没有 input，只能点选项行
    if (option.row) {
      option.row.click();
      return true;
    }
    return false;
  }

  function setInputValue(element, value) {
    const prototype =
      element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setEditableValue(element, value) {
    element.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    try {
      document.execCommand("insertText", false, value);
    } catch (error) {
      element.textContent = value;
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /* ---------------------- 提交与进入下一节 ---------------------- */

  function findSubmitButton(docs) {
    const labelPattern = /^(提交|交卷|提交答案|确认提交|提交试卷|提交测验|完成提交|保存并提交)$/;
    for (const doc of docs) {
      const controls = [...doc.querySelectorAll("button, a, input[type='button'], input[type='submit'], [role='button']")];
      const hit = controls.find((el) => {
        if (!isVisibleIn(el) || el.disabled) return false;
        if (el.getAttribute("aria-disabled") === "true") return false;
        const label = norm(el.innerText || el.value || el.getAttribute("aria-label") || "");
        return labelPattern.test(label);
      });
      if (hit) return hit;
    }
    return null;
  }

  function findConfirmControl(docs) {
    for (const doc of docs) {
      for (const selector of AI_CONFIRM_SELECTORS) {
        const el = doc.querySelector(selector);
        if (el && isVisibleIn(el)) return el;
      }
    }
    for (const doc of docs) {
      const controls = [...doc.querySelectorAll("button, a, [role='button']")].filter(isVisibleIn);
      const hit = controls.find((el) => {
        if (el.disabled) return false;
        return /^(确定|确认|继续|是的|是)$/.test(norm(el.innerText));
      });
      if (hit) return hit;
    }
    return null;
  }

  async function waitForSubmitResult(docs, timeoutMs) {
    const start = Date.now();
    const initialHref = location.href;
    while (Date.now() - start < timeoutMs) {
      await sleep(700);
      if (location.href !== initialHref) return true;
      for (const doc of docs) {
        if (!doc.body) continue;
        const text = doc.body.innerText || "";
        if (/提交成功|答题完成|提交完成|已提交|本次得分|查看成绩|查看结果/.test(text)) return true;
      }
    }
    return false;
  }

  async function submitQuizAnswers() {
    const docs = getQuizDocuments();
    const button = findSubmitButton(docs);
    if (!button) {
      aiLog("未找到提交按钮", "err");
      return false;
    }
    aiLog("点击提交按钮…");
    button.click();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(500);
      const confirm = findConfirmControl(docs);
      if (confirm) {
        confirm.click();
        aiLog("已点击确认");
        break;
      }
    }

    return waitForSubmitResult(docs, 25000);
  }

  function clickNextLesson() {
    let result = findNextLessonControl();
    if (!result.control && window.opener && !window.opener.closed) {
      try {
        if (window.opener.document) {
          result = findNextLessonControl(window.opener.document);
        }
      } catch (error) {
        // 跨域 opener 无法读取
      }
    }
    if (result.ambiguous) {
      aiLog("找到多个“下一节”控件，请手动切换", "err");
      return false;
    }
    if (!result.control) return false;
    result.control.click();
    return true;
  }

  function currentCourseId() {
    try {
      return new URL(location.href).searchParams.get("courseId") || "";
    } catch (error) {
      return "";
    }
  }

  function notifyTaskCompleted() {
    aiStoreSet(AI_STORE.completed, {
      at: Date.now(),
      courseId: currentCourseId(),
      href: location.href
    });
  }

  function maybeAdvanceFromCompletedTask() {
    if (!settings.autoNext) return false;
    const completed = aiStoreGet(AI_STORE.completed, null);
    if (!completed || !completed.at) return false;
    if (Date.now() - completed.at > 120000) {
      aiStoreSet(AI_STORE.completed, null);
      return false;
    }

    const courseId = currentCourseId();
    if (completed.courseId && courseId && completed.courseId !== courseId) {
      return false;
    }

    // 当前页面还有视频没看完时先不切走，等视频结束后由 advanceAfterVideo 处理
    const playingVideo = findVideo();
    if (playingVideo && !playingVideo.ended) {
      return false;
    }

    const result = findNextLessonControl();
    if (result.ambiguous || !result.control) return false;

    aiStoreSet(AI_STORE.completed, null);
    setStatus("检测到测验已完成，正在进入下一节");
    result.control.click();
    return true;
  }

  function looksActiveControl(element) {
    let node = element;
    for (let depth = 0; node && depth < 2; depth += 1, node = node.parentElement) {
      const className = String(node.className || "");
      if (/(^|\s)(active|current|selected|on)(\s|$)/.test(className)) return true;
      if (node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-current")) {
        return true;
      }
    }
    return false;
  }

  // 页面上的“任务点已完成”标记（视频/阅读任务完成后出现的绿色提示）
  function taskPointCompletedOnPage() {
    for (const doc of getQuizDocuments()) {
      if (!doc.body) continue;
      const bodyText = doc.body.innerText || "";
      if (
        !bodyText.includes("任务点已完成") &&
        !bodyText.includes("任务点已全部完成") &&
        !bodyText.includes("本节任务点已完成")
      ) {
        continue;
      }
      const nodes = doc.querySelectorAll("span, div, p, em, i, b, strong, label");
      for (const node of nodes) {
        const text = (node.textContent || "").replace(/\s+/g, "");
        if (!text || text.length > 12) continue;
        if (
          text.includes("任务点已完成") ||
          text.includes("任务点已全部完成") ||
          text.includes("本节任务点已完成")
        ) {
          if (isVisibleIn(node)) return true;
        }
      }
    }
    return false;
  }

  function looksActiveControl(element) {
    const candidates = new Set([element]);
    const clickable = element.closest("a, button, li, [role='button']");
    if (clickable) {
      candidates.add(clickable);
    }
    for (const node of candidates) {
      const className = String(node.className || "");
      if (/(^|\s)(active|current|selected|on)(\s|$)/.test(className)) return true;
      if (node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-current")) {
        return true;
      }
    }
    return false;
  }

  // “1 课程视频 / 2 章节测验”这类任务点页签里的章节测验入口
  function findQuizTabControl() {
    for (const doc of getQuizDocuments()) {
      let nodes = [];
      try {
        nodes = [...doc.querySelectorAll("a, button, [role='button'], li, span, div, p")];
      } catch (error) {
        continue;
      }
      let best = null;
      for (const node of nodes) {
        if (!isVisibleIn(node)) continue;
        const text = (node.textContent || "").replace(/\s+/g, "").trim();
        if (!text || text.length > 16) continue;
        if (!text.includes("章节测验") && !text.includes("章节测试")) continue;
        if (looksActiveControl(node)) continue;
        if (!best || text.length < best.text.length) {
          best = { node, text };
        }
      }
      if (best) {
        return best.node.closest("a, button, li, [role='button']") || best.node;
      }
    }
    return null;
  }

  function simulateClick(element) {
    const view = element.ownerDocument.defaultView || window;
    const rect = element.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      view,
      clientX: rect.left + Math.max(1, rect.width / 2),
      clientY: rect.top + Math.max(1, rect.height / 2),
      button: 0
    };
    try {
      if (view.PointerEvent) {
        element.dispatchEvent(
          new view.PointerEvent("pointerdown", { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      }
      element.dispatchEvent(new view.MouseEvent("mousedown", base));
      if (view.PointerEvent) {
        element.dispatchEvent(
          new view.PointerEvent("pointerup", { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      }
      element.dispatchEvent(new view.MouseEvent("mouseup", base));
      element.dispatchEvent(new view.MouseEvent("click", base));
    } catch (error) {
      try {
        element.click();
      } catch (err) {
        // ignore
      }
    }
  }

  let lastTaskPointAdvanceAt = 0;
  let lastCompletionHintAt = 0;
  let lastMarkerDetectedAt = 0;

  function maybeAdvanceCompletedTaskPoint() {
    if (!settings.autoNext) return false;
    if (Date.now() - lastTaskPointAdvanceAt < 8000) return false;
    if (!taskPointCompletedOnPage()) return false;

    if (Date.now() - lastMarkerDetectedAt > 5000) {
      lastMarkerDetectedAt = Date.now();
      console.log("[学习通视频辅助] 检测到“任务点已完成”标记");
    }

    const quizEntry = findQuizEntryControl();
    const quizTab = quizEntry ? null : findQuizTabControl();
    const next = quizEntry || quizTab ? null : findNextLessonControl();
    if (next && next.ambiguous) return false;
    const control = quizEntry || quizTab || (next && next.control);
    if (!control) {
      if (Date.now() - lastCompletionHintAt > 6000) {
        lastCompletionHintAt = Date.now();
        console.log(
          "[学习通视频辅助] 已检测到“任务点已完成”，但没有找到“章节测验”页签或下一节控件"
        );
      }
      return false;
    }

    lastTaskPointAdvanceAt = Date.now();
    aiStoreSet(AI_STORE.completed, null);

    const video = findVideo();
    if (video && !video.paused) {
      try {
        video.pause();
      } catch (error) {
        // ignore
      }
    }

    setStatus(
      quizEntry || quizTab
        ? "任务点已完成，正在打开章节测验"
        : "任务点已完成，正在进入下一节"
    );
    console.log(
      "[学习通视频辅助] 检测到任务点已完成，跳转目标：",
      (control.textContent || "").replace(/\s+/g, " ").trim() || control
    );
    if (control === quizEntry || control === quizTab) {
      simulateClick(control);
    } else {
      control.click();
    }
    return true;
  }

  /* ---------------------- 主流程 ---------------------- */

  async function runAiAnswering() {
    if (aiRunning) return;
    const found = pickQuestions(getQuizDocuments());
    if (!found) {
      setAiStatus("未找到可识别的题目");
      aiLog("未找到可识别的题目，请在测验/作业页面使用", "err");
      return;
    }

    aiRunning = true;
    aiCancelled = false;
    aiRunEpoch += 1;
    expandPanelSafe();
    if (aiStartButton) aiStartButton.disabled = true;

    try {
      const provider = settings.aiProvider;
      aiLog(`识别到 ${found.questions.length} 道题，模型：${AI_NAME[provider]}`);
      setAiStatus(`正在作答：${found.questions.length} 道题`);

      if (!ensureAiWindow(provider)) return;

      if (!(await waitAiReady(provider, 30000))) {
        aiLog("AI 窗口未就绪：请先在弹出窗口里登录，然后重新点击“开始AI答题”", "err");
        return;
      }
      aiLog("AI 窗口已就绪", "ok");

      const batches = chunk(found.questions, AI_BATCH_SIZE);
      let filledTotal = 0;
      for (let index = 0; index < batches.length; index += 1) {
        if (aiCancelled) {
          aiLog("已停止");
          return;
        }
        const batch = batches[index];
        aiLog(`第 ${index + 1}/${batches.length} 批：向 ${AI_NAME[provider]} 提问（${batch.length} 题）`);

        let reply;
        try {
          reply = await askAi(buildPrompt(batch), provider);
        } catch (error) {
          aiLog(`请求失败：${(error && error.message) || error}`, "err");
          aiLog("可点击“复制题目”手动提问", "err");
          return;
        }

        const parsed = parseAiAnswers(reply);
        if (!parsed) {
          console.warn("[学习通AI答题] 无法解析的 AI 回复：\n" + reply);
          aiLog("AI 回复无法解析为答案，原始内容已输出到控制台", "err");
          return;
        }

        const filled = applyAiAnswers(batch, parsed);
        filledTotal += filled;
        aiLog(`本批已填写 ${filled}/${batch.length} 题`, filled === batch.length ? "ok" : "err");
        setAiStatus(`已填写 ${filled}/${batch.length} 题（第 ${index + 1}/${batches.length} 批）`);
      }

      if (aiCancelled) {
        aiLog("已停止");
        return;
      }

      if (filledTotal < found.questions.length) {
        aiLog(
          `有 ${found.questions.length - filledTotal} 题未能自动填写，已跳过自动提交，请检查后手动提交`,
          "err"
        );
        setAiStatus("部分题目未填写，请检查后手动提交");
        return;
      }

      if (!settings.aiAutoSubmit) {
        aiLog("已全部填写，请核对后手动提交", "ok");
        setAiStatus("已全部填写，等待手动提交");
        return;
      }

      aiLog("开始自动提交…");
      const submitted = await submitQuizAnswers();
      if (!submitted) {
        aiLog("未能确认提交结果，请手动检查页面", "err");
        return;
      }
      aiLog("提交完成", "ok");

      if (!settings.autoNext) return;
      if (clickNextLesson()) {
        aiStoreSet(AI_STORE.completed, null);
        aiLog("已进入下一节", "ok");
      } else {
        notifyTaskCompleted();
        aiLog("已通知课程页继续，等待自动进入下一节…");
      }
    } catch (error) {
      aiLog(`答题流程出错：${(error && error.message) || error}`, "err");
    } finally {
      aiRunning = false;
      if (aiStartButton) aiStartButton.disabled = false;
    }
  }

  function expandPanelSafe() {
    if (!shadow) return;
    const popup = shadow.querySelector(".popup");
    if (popup && popup.hidden) {
      popup.hidden = false;
      launcher?.setAttribute("aria-expanded", "true");
    }
    if (quizTab) quizTab.click();
    updatePopupPlacement();
  }

  /* ==================== AI 网页版一侧：提问与抓取回答 ==================== */

  function isReplyNode(el) {
    if (!isVisibleIn(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 200 || rect.height < 10) return false;
    if (el.closest("textarea, [contenteditable='true'], header, nav")) return false;
    return true;
  }

  function dedupeOuter(nodes) {
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  }

  function getReplyNodes() {
    for (const selector of AI_REPLY_SELECTORS) {
      let nodes = [];
      try {
        nodes = [...document.querySelectorAll(selector)];
      } catch (error) {
        continue;
      }
      nodes = dedupeOuter(nodes.filter(isReplyNode));
      if (nodes.length) return nodes;
    }
    return [];
  }

  function findComposer() {
    let candidates = [];
    try {
      candidates = [...document.querySelectorAll("textarea, [contenteditable='true']")];
    } catch (error) {
      return null;
    }
    candidates = candidates.filter((el) => {
      if (!isVisibleIn(el)) return false;
      if (el.tagName === "TEXTAREA" && (el.disabled || el.readOnly)) return false;
      if (el.parentElement && el.parentElement.closest("[contenteditable='true']")) return false;
      return true;
    });
    candidates.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return candidates[0] || null;
  }

  function composerValue(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.value || "";
    return el.innerText || el.textContent || "";
  }

  function setComposerText(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      return;
    }
    const selection = window.getSelection();
    if (selection && selection.removeAllRanges) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    try {
      document.execCommand("insertText", false, text);
    } catch (error) {
      // ignore
    }
    if (composerValue(el).trim() !== text.trim()) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }
  }

  function dispatchEnter(el) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true
        })
      );
    }
  }

  function findSendButton(input) {
    const inputRect = input.getBoundingClientRect();
    let candidates = [];
    try {
      candidates = [...document.querySelectorAll("button, [role='button'], div[class*='send'], div[class*='btn']")];
    } catch (error) {
      return null;
    }
    candidates = candidates.filter((el) => {
      if (!isVisibleIn(el)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.top < inputRect.top - 20) return false;
      if (rect.top > inputRect.bottom + 160) return false;
      return true;
    });
    const labeled = candidates.filter((el) =>
      /发送|send/i.test(
        [el.getAttribute("aria-label"), el.getAttribute("title"), el.textContent].filter(Boolean).join(" ")
      )
    );
    const pool = labeled.length ? labeled : candidates;
    pool.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    return pool[0] || null;
  }

  function hasStopButton() {
    let nodes = [];
    try {
      nodes = [...document.querySelectorAll("button, [role='button'], div[role='button']")];
    } catch (error) {
      return false;
    }
    return nodes.some((el) => {
      if (!isVisibleIn(el)) return false;
      const label = [el.getAttribute("aria-label"), el.getAttribute("title"), el.textContent]
        .filter(Boolean)
        .join(" ")
        .trim();
      return /停止生成|停止回答|停止输出|stop generating|stop response/i.test(label);
    });
  }

  async function waitForComposer(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let composer = findComposer();
    while (!composer && Date.now() < deadline) {
      await sleep(500);
      composer = findComposer();
    }
    return composer;
  }

  async function sendPrompt(input, prompt) {
    const before = getReplyNodes().length;
    setComposerText(input, prompt);
    await sleep(250);
    dispatchEnter(input);

    let deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (getReplyNodes().length > before) return before;
      if (!composerValue(input).trim()) return before;
    }

    const button = findSendButton(input);
    if (!button) throw new Error("回车未能发送，且未找到发送按钮");
    button.click();
    deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (getReplyNodes().length > before) return before;
    }
    throw new Error("消息未能发送，请确认 AI 窗口已登录且可以正常对话");
  }

  async function waitForReply(baseline, prompt, timeoutMs = 300000) {
    const start = Date.now();
    const marker = String(prompt || "").slice(0, 24);
    let lastText = "";
    let stableTicks = 0;
    while (Date.now() - start < timeoutMs) {
      await sleep(700);
      const nodes = getReplyNodes();
      if (nodes.length <= baseline) continue;
      const text = (nodes[nodes.length - 1].innerText || "").trim();
      if (!text) continue;
      // 有些站点会把用户刚发出的问题也渲染成 markdown 节点，这里排除它
      if (marker && text.includes(marker)) {
        stableTicks = 0;
        lastText = "";
        continue;
      }
      if (hasStopButton()) {
        stableTicks = 0;
        lastText = text;
        continue;
      }
      if (text === lastText) {
        stableTicks += 1;
        if (stableTicks >= 3) return text;
      } else {
        stableTicks = 0;
        lastText = text;
      }
    }
    throw new Error("等待 AI 回复超时（300 秒）");
  }

  async function askInPage(prompt) {
    const composer = await waitForComposer(20000);
    if (!composer) throw new Error("未找到输入框，请先在 AI 窗口完成登录");
    const baseline = await sendPrompt(composer, prompt);
    return waitForReply(baseline, prompt);
  }

  function initAiSide(provider) {
    // 只处理脚本自己打开的 AI 窗口，避免同一站点多个标签页重复提问
    if (window.name !== `cxai-${provider}`) {
      return;
    }
    if (!aiHasStorage()) {
      console.warn("[学习通AI答题] 没有拿到 GM 存储权限，无法和学习通页面通信");
      return;
    }

    const beat = () => {
      aiStoreSet(AI_STORE.heartbeat, {
        provider,
        ready: !!findComposer(),
        href: location.href,
        at: Date.now()
      });
    };
    beat();
    setInterval(beat, 3000);

    let busy = false;
    async function handleRequest(request) {
      if (busy || !request || !request.id || request.provider !== provider) return;
      if (Date.now() - (request.createdAt || 0) > AI_REQUEST_TTL) return;
      const reply = aiStoreGet(AI_STORE.reply, null);
      if (reply && reply.id === request.id) return;

      busy = true;
      try {
        const text = await askInPage(request.prompt);
        aiStoreSet(AI_STORE.reply, { id: request.id, provider, text, error: "", at: Date.now() });
      } catch (error) {
        aiStoreSet(AI_STORE.reply, {
          id: request.id,
          provider,
          text: "",
          error: String((error && error.message) || error),
          at: Date.now()
        });
      } finally {
        busy = false;
      }
    }

    if (typeof GM_addValueChangeListener === "function") {
      GM_addValueChangeListener(AI_STORE.request, (name, oldValue, newValue) => {
        if (newValue) void handleRequest(newValue);
      });
    }
    setInterval(() => {
      void handleRequest(aiStoreGet(AI_STORE.request, null));
    }, 1500);
  }

  function updatePanel() {
    if (!statusElement || !playButton) {
      return;
    }

    const quiz = detectQuizState();
    const video = quiz.active ? null : findVideo();

    playButton.disabled = quiz.active || !video;
    if (soundButton) {
      soundButton.disabled = quiz.active || !video;
    }
    if (rateInput) {
      rateInput.disabled = quiz.active;
    }
    if (applyRateButton) {
      applyRateButton.disabled = quiz.active;
    }
    if (quizEntryButton) {
      quizEntryButton.hidden = quiz.active || !quizEntryControl;
    }

    const popup = shadow.querySelector(".popup");
    if (popup && !popup.hidden) {
      updatePopupPlacement();
    }

    updateAiQuizStatus(quiz);

    if (quiz.active) {
      playButton.textContent = "播放";
      if (soundButton) {
        soundButton.textContent = "静音";
        soundButton.setAttribute("aria-pressed", "false");
      }
      statusElement.textContent = quiz.questionCount > 0
        ? `当前是章节测验，检测到 ${quiz.questionCount} 道题；在“答题”页签使用 AI 作答`
        : "当前是章节测验 / 作业 / 考试页；若页面空白，等待 3–5 秒后刷新并重新进入";
      return;
    }

    if (!video) {
      playButton.textContent = "播放";
      if (soundButton) {
        soundButton.textContent = "静音";
        soundButton.setAttribute("aria-pressed", "false");
      }
      statusElement.textContent = "暂未检测到可控制的视频";
      return;
    }

    playButton.textContent = video.paused ? "播放" : "暂停";
    if (soundButton) {
      soundButton.textContent = video.muted ? "开启声音" : "静音";
      soundButton.setAttribute("aria-pressed", String(video.muted));
    }
    if (rateInput && shadow.activeElement !== rateInput) {
      rateInput.value = String(video.playbackRate);
    }
    statusElement.textContent =
      lastMessage || `视频 ${video.paused ? "已暂停" : "正在播放"} · ${video.playbackRate}x`;
  }

  // 老师在课程里限制了倍速/声音时，学习通播放器会反复把属性写回去。
  // 这里在 HTMLMediaElement 原型上接管这几个属性：被"锁定"的视频会忽略外部写入，
  // 播放器再调用 video.playbackRate = 1 也不会生效。
  function installMediaGuards() {
    const prototype = pageGlobal.HTMLMediaElement.prototype;
    if (prototype[mediaGuardFlag]) {
      return;
    }

    try {
      Object.defineProperty(prototype, mediaGuardFlag, {
        value: true,
        configurable: true
      });
    } catch (error) {
      console.warn("[学习通视频辅助] 无法标记媒体属性守卫。", error);
    }

    if (nativePlaybackRate && nativePlaybackRate.get && nativePlaybackRate.set) {
      Object.defineProperty(prototype, "playbackRate", {
        configurable: true,
        enumerable: nativePlaybackRate.enumerable,
        get() {
          return nativePlaybackRate.get.call(this);
        },
        set(value) {
          const forced = forcedRates.get(this);
          nativePlaybackRate.set.call(this, forced === undefined ? value : forced);
        }
      });
    }

    if (
      nativeDefaultPlaybackRate &&
      nativeDefaultPlaybackRate.get &&
      nativeDefaultPlaybackRate.set
    ) {
      Object.defineProperty(prototype, "defaultPlaybackRate", {
        configurable: true,
        enumerable: nativeDefaultPlaybackRate.enumerable,
        get() {
          return nativeDefaultPlaybackRate.get.call(this);
        },
        set(value) {
          const forced = forcedRates.get(this);
          nativeDefaultPlaybackRate.set.call(this, forced === undefined ? value : forced);
        }
      });
    }

    if (nativeMuted && nativeMuted.get && nativeMuted.set) {
      Object.defineProperty(prototype, "muted", {
        configurable: true,
        enumerable: nativeMuted.enumerable,
        get() {
          return nativeMuted.get.call(this);
        },
        set(value) {
          if (value && soundLocked.has(this)) {
            nativeMuted.set.call(this, false);
            return;
          }
          nativeMuted.set.call(this, value);
        }
      });
    }
  }

  // 万一播放器拿到了守卫安装前的原生描述符，这里再兜一次（带节流，避免和播放器来回互改）
  function reapplyMediaGuards(video) {
    const now = Date.now();
    const last = lastGuardFixAt.get(video) || { rate: 0, sound: 0 };

    if (
      forcedRates.has(video) &&
      nativePlaybackRate &&
      nativePlaybackRate.get &&
      nativePlaybackRate.set
    ) {
      const target = forcedRates.get(video);
      if (
        Math.abs(nativePlaybackRate.get.call(video) - target) >= 0.001 &&
        now - last.rate > 250
      ) {
        last.rate = now;
        nativePlaybackRate.set.call(video, target);
      }
    }

    if (
      soundLocked.has(video) &&
      nativeMuted &&
      nativeMuted.get &&
      nativeMuted.set &&
      nativeMuted.get.call(video) === true &&
      now - last.sound > 250
    ) {
      last.sound = now;
      nativeMuted.set.call(video, false);
    }

    // 有些播放器用 volume = 0 代替 muted
    if (soundLocked.has(video) && video.volume === 0 && now - last.sound > 250) {
      last.sound = now;
      const volume = lastVolume.get(video);
      try {
        video.volume = volume && volume > 0 ? volume : 1;
      } catch (error) {
        console.warn("[学习通视频辅助] 恢复音量失败。", error);
      }
    }

    lastGuardFixAt.set(video, last);
  }

  // 自动开声音前先确认用户已经和页面交互过，否则浏览器可能直接暂停视频
  function canUnmuteSafely() {
    const activation = navigator.userActivation;
    return !activation || activation.hasBeenActive !== false;
  }

  function setSoundOn(video, on) {
    if (on) {
      soundLocked.add(video);
      video.muted = false;
      if (video.volume > 0) {
        lastVolume.set(video, video.volume);
      } else {
        try {
          video.volume = lastVolume.get(video) || 1;
        } catch (error) {
          console.warn("[学习通视频辅助] 恢复音量失败。", error);
        }
      }
    } else {
      soundLocked.delete(video);
      video.muted = true;
    }
  }

  function applyPlaybackRate(video, rate) {
    try {
      // 倍速不是 1x 时锁定，播放器改回去也会被忽略
      if (Math.abs(rate - 1) >= 0.001) {
        forcedRates.set(video, rate);
      } else {
        forcedRates.delete(video);
      }
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    } catch (error) {
      console.error("[学习通视频辅助] 设置视频倍速失败。", error);
      return false;
    }

    const applied = Math.abs(video.playbackRate - rate) < 0.001;
    if (rateInput) {
      rateInput.value = String(video.playbackRate);
    }
    return applied;
  }

  function getPlaybackErrorMessage(error, automatic) {
    if (error && error.name === "NotAllowedError") {
      return automatic
        ? "浏览器限制自动播放，请点击“播放”按钮开始"
        : "浏览器阻止了播放，请先在播放器中点击播放";
    }
    return `播放失败：${error && error.message ? error.message : "浏览器未允许播放"}`;
  }

  function getAutoPlayState(video) {
    let state = autoPlayStates.get(video);
    if (!state) {
      state = { phase: "pending", inFlight: false, lastAttempt: 0 };
      autoPlayStates.set(video, state);
    }
    return state;
  }

  function resetAutoPlayState(video) {
    const state = getAutoPlayState(video);
    state.phase = "pending";
    state.lastAttempt = 0;
  }

  // phase: "pending" 还在等待合适时机自动播放；"done" 已自动播放过；
  // "blocked" 浏览器要求用户手势解锁，需等待用户操作后再试
  function attemptAutoPlay(video) {
    if (!settings.autoPlay || !video.isConnected || video.ended || !video.paused) {
      return;
    }

    const state = getAutoPlayState(video);
    if (state.phase !== "pending" || state.inFlight) {
      return;
    }

    const now = Date.now();
    if (now - state.lastAttempt < 800) {
      return;
    }
    state.lastAttempt = now;

    const start = (muted) => {
      state.inFlight = true;
      if (muted) {
        // 静音兜底要真的能静音，先解除声音锁定
        soundLocked.delete(video);
        video.muted = true;
      }

      video.play().then(
        () => {
          state.inFlight = false;
          state.phase = "done";
          if (muted && settings.soundOn && canUnmuteSafely()) {
            // 之前开过声音：先静音起播，再恢复声音
            setSoundOn(video, true);
            setStatus("已自动播放，声音已开启");
            return;
          }
          setStatus(
            muted ? "已静音自动播放，点击“开启声音”恢复声音" : "已按设置开始播放"
          );
        },
        (error) => {
          state.inFlight = false;
          const name = error && error.name;
          if (name === "NotAllowedError") {
            if (!muted) {
              start(true);
              return;
            }
            state.phase = "blocked";
            hasBlockedAutoPlay = true;
            setStatus("浏览器限制自动播放，点击页面任意位置后重试");
            return;
          }
          // 视频尚未就绪（无媒体源、加载被中断等），保持 pending 稍后重试
          if (name === "NotSupportedError" || name === "AbortError") {
            return;
          }
          setStatus(getPlaybackErrorMessage(error, true));
        }
      );
    };

    start(false);
  }

  function bindVideo(video) {
    if (boundVideos.has(video)) {
      return;
    }

    boundVideos.add(video);
    // 视频换源或重新加载后，重新允许自动播放
    video.addEventListener("loadstart", () => resetAutoPlayState(video));
    video.addEventListener("emptied", () => resetAutoPlayState(video));
    // 媒体一就绪就立刻尝试播放，不必等轮询
    video.addEventListener("loadedmetadata", () => attemptAutoPlay(video));
    video.addEventListener("canplay", () => attemptAutoPlay(video));
    video.addEventListener("ended", () => {
      if (settings.endedNotice) {
        setStatus("视频已自然播放结束", 5000);
      }
      advanceAfterVideo(video);
    });
    video.addEventListener("play", () => {
      if (Math.abs(video.playbackRate - settings.playbackRate) >= 0.001) {
        applyPlaybackRate(video, settings.playbackRate);
      }
      if (settings.soundOn && video.muted && canUnmuteSafely()) {
        setSoundOn(video, true);
      }
      clearStatusMessage();
    });
    video.addEventListener("pause", clearStatusMessage);
    video.addEventListener("ratechange", () => {
      // 播放器把倍速改回去时，重新锁定
      reapplyMediaGuards(video);
      clearStatusMessage();
    });
    video.addEventListener("volumechange", () => {
      // 播放器把声音关掉时，重新打开
      reapplyMediaGuards(video);
    });
  }

  function isPanelStale(element) {
    const lastAlive = Number(element.getAttribute(panelAliveKey) || 0);
    return Date.now() - lastAlive >= panelAliveTimeout;
  }

  function createPanel(video) {
    if (host) {
      return;
    }

    const existingPanel = uiDocument.getElementById(panelId);
    if (existingPanel) {
      if (!isPanelStale(existingPanel)) {
        // 顶层页面里已有一块由仍然存活的 frame 实例管理的面板
        return;
      }
      // 旧面板的宿主实例已经销毁（iframe 重新加载过），它的监听全部失效，删掉重建
      existingPanel.remove();
    }

    host = uiDocument.createElement("div");
    host.id = panelId;
    host.setAttribute(panelAliveKey, String(Date.now()));
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial; position: fixed; z-index: 2147483647;
          display: block; width: 52px; height: 52px;
        }
        .launcher, .popup {
          position: absolute; right: auto; bottom: auto;
          color: #0f172a; background: #fff; border: 1px solid #e2e8f0;
          box-shadow: 0 10px 30px #0f172a24; font: 14px/1.45 system-ui, sans-serif;
        }
        .launcher {
          left: 0; top: 0; display: grid; width: 52px; height: 52px;
          padding: 0; place-items: center; cursor: grab; border-radius: 50%;
          color: #fff; background: linear-gradient(145deg, #2563eb, #0891b2);
          border: 1px solid #bfdbfe; box-shadow: 0 8px 22px #1d4ed866;
          touch-action: none; user-select: none;
          transition: transform .16s ease, box-shadow .16s ease;
        }
        .launcher:hover { transform: translateY(-2px); box-shadow: 0 11px 25px #1d4ed877; }
        .launcher svg { width: 24px; height: 24px; }
        .sr-only {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
        }
        .launcher:active, .header:active { cursor: grabbing; }
        .popup {
          left: 0; top: calc(100% + 10px); width: min(330px, calc(100vw - 32px));
          padding: 0; overflow: hidden; border-radius: 16px;
          display: flex; flex-direction: column; max-height: calc(100vh - 24px);
        }
        .popup.align-right { left: auto; right: 0; }
        .popup.above { top: auto; bottom: calc(100% + 10px); }
        .popup[hidden], [hidden] { display: none !important; }
        .header, .tabs, .content { padding: 12px 14px; }
        .content { min-height: 0; overflow-y: auto; }
        .header {
          display: flex; align-items: center; justify-content: space-between;
          border-bottom: 1px solid #e2e8f0; font-weight: 700;
          cursor: grab; touch-action: none; user-select: none;
        }
        .tabs { display: flex; gap: 8px; padding-bottom: 0; }
        .content { padding-top: 12px; }
        .status { min-height: 20px; margin: 0 0 12px; color: #475569; }
        .controls { display: grid; gap: 10px; }
        .transport { display: flex; gap: 8px; }
        .transport button { flex: 1; }
        .rate-control { display: flex; align-items: center; gap: 8px; }
        .rate-control label { color: #475569; }
        .rate-input {
          width: 62px; min-height: 32px; padding: 4px 6px; box-sizing: border-box;
          background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;
          color: inherit; font: inherit;
        }
        .rate-suffix { color: #64748b; }
        .apply-rate { margin-left: auto; }
        .quiz-entry { color: #1d4ed8; background: #eff6ff; border-color: #93c5fd; }
        .quiz-guide {
          margin: 0 0 10px; padding: 9px 10px; border: 1px solid #bfdbfe;
          border-radius: 10px; background: #eff6ff; color: #1e40af; font-size: 12px;
        }
        .quiz-guide p { margin: 0 0 6px; }
        .quiz-guide p:last-child { margin-bottom: 0; }
        .ai-status {
          margin: 0 0 10px; padding: 8px 10px; border: 1px solid #bfdbfe;
          border-radius: 10px; background: #eff6ff; color: #1e40af; font-size: 12px;
        }
        .ai-box { display: grid; gap: 9px; }
        .ai-row { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; }
        .ai-row select {
          flex: 1; min-width: 0; min-height: 32px; padding: 4px 6px; box-sizing: border-box;
          background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;
          color: inherit; font: inherit;
        }
        .ai-row label { display: inline-flex; gap: 5px; align-items: center; color: #475569; }
        .ai-row .ai-start { flex: 1; }
        .ai-log {
          max-height: 148px; overflow-y: auto; padding: 7px 8px; border: 1px solid #e2e8f0;
          border-radius: 9px; background: #f8fafc; color: #475569;
          font-size: 11px; line-height: 1.55; white-space: pre-wrap;
        }
        .ai-log .err { color: #b91c1c; }
        .ai-log .ok { color: #15803d; }
        .ai-stop { color: #b91c1c; }
        .setting { display: flex; gap: 9px; align-items: flex-start; margin: 0 0 12px; }
        .hint { margin: 10px 0 0; color: #64748b; font-size: 12px; }
        input { accent-color: #3b82f6; margin-top: 3px; }
        button {
          min-height: 32px; padding: 5px 10px; cursor: pointer;
          color: inherit; background: #f1f5f9; border: 1px solid #cbd5e1;
          border-radius: 8px; font: inherit; white-space: nowrap;
        }
        .tabs button { flex: 1; }
        button[aria-selected="true"] { color: #1d4ed8; background: #eff6ff; border-color: #93c5fd; }
        button:disabled { cursor: not-allowed; opacity: .55; }
        .close { min-height: 28px; padding: 2px 8px; color: #475569; }
        .play { color: #fff; background: #2563eb; border-color: #2563eb; }
        .apply-rate { color: #fff; background: #2563eb; border-color: #2563eb; }
      </style>
      <button class="launcher" type="button" aria-label="打开学习助手" title="学习助手" aria-expanded="false">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="6" width="12" height="12" rx="2.2" stroke="currentColor" stroke-width="1.8"/>
          <path d="M15.5 10 20 7.5v9l-4.5-2.5" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
          <path d="M8.3 9.2 13 12l-4.7 2.8V9.2Z" fill="currentColor"/>
        </svg>
        <span class="sr-only">学习助手</span>
      </button>
      <section class="popup" role="dialog" aria-label="学习通学习助手" hidden>
        <header class="header">
          <span>学习助手</span>
          <button class="close" type="button" aria-label="关闭弹窗">关闭</button>
        </header>
        <nav class="tabs" aria-label="弹窗设置">
          <button class="player-tab" type="button" aria-selected="true">播放</button>
          <button class="quiz-tab" type="button" aria-selected="false">答题</button>
          <button class="settings-tab" type="button" aria-selected="false">设置</button>
        </nav>
        <section class="content player-view">
          <div class="status" role="status" aria-live="polite">正在检测视频…</div>
          <div class="controls">
            <div class="transport">
              <button class="play" type="button">播放</button>
              <button class="sound-toggle" type="button">静音</button>
            </div>
            <div class="rate-control">
              <label for="cx-video-rate">倍速</label>
              <input class="rate-input" id="cx-video-rate" type="number"
                min="0.25" max="3" step="0.05" value="1" aria-label="自定义播放倍速">
              <span class="rate-suffix" aria-hidden="true">x</span>
              <button class="apply-rate" type="button">应用</button>
            </div>
            <button class="quiz-entry" type="button" hidden>去作答</button>
          </div>
        </section>
        <section class="content quiz-view" hidden>
          <div class="ai-status" data-ai-status>当前不是测验页</div>
          <div class="quiz-guide">
            <p>1. 进入测验后会自动开始答题；首次需点“打开AI窗口”并登录。</p>
            <p>2. 脚本会解析题目并自动填写；“自动提交”默认开启，可在本页签关闭。</p>
            <p>3. 勾选“提交后进入下一节”，提交成功会自动切换章节。</p>
          </div>
          <div class="ai-box">
            <div class="ai-row">
              <select id="cx-ai-provider" aria-label="答题模型">
                <option value="deepseek">DeepSeek 网页版</option>
                <option value="doubao">豆包网页版</option>
              </select>
              <button class="ai-open" type="button">打开AI窗口</button>
            </div>
            <div class="ai-row">
              <label><input type="checkbox" data-ai-setting="autoSubmit"> 自动提交</label>
              <label><input type="checkbox" data-ai-setting="autoNext"> 提交后进入下一节</label>
            </div>
            <div class="ai-row">
              <label><input type="checkbox" data-ai-setting="autoStart"> 进入测验自动答题</label>
            </div>
            <div class="ai-row">
              <button class="ai-start play" type="button">开始AI答题</button>
              <button class="ai-stop" type="button">停止</button>
              <button class="ai-copy" type="button">复制题目</button>
            </div>
            <div class="ai-log" data-ai-log></div>
          </div>
        </section>
        <section class="content settings-view" hidden>
          <label class="setting">
            <input type="checkbox" data-setting="autoPlay">
            <span>检测到视频时自动播放</span>
          </label>
          <label class="setting">
            <input type="checkbox" data-setting="soundOn">
            <span>自动开启声音</span>
          </label>
          <label class="setting">
            <input type="checkbox" data-setting="autoNext">
            <span>视频自然结束后自动进入下一节</span>
          </label>
          <label class="setting">
            <input type="checkbox" data-setting="rememberRate">
            <span>记住播放速度</span>
          </label>
          <label class="setting">
            <input type="checkbox" data-setting="endedNotice">
            <span>视频自然结束时提醒</span>
          </label>
          <p class="hint">视频自然结束后会自动点击“下一节”；测验提交后也会按“答题”页签里的设置切换章节。</p>
        </section>
      </section>
    `;

    statusElement = shadow.querySelector(".status");
    playButton = shadow.querySelector(".play");
    soundButton = shadow.querySelector(".sound-toggle");
    launcher = shadow.querySelector(".launcher");
    playerTab = shadow.querySelector(".player-tab");
    quizTab = shadow.querySelector(".quiz-tab");
    settingsTab = shadow.querySelector(".settings-tab");
    playerView = shadow.querySelector(".player-view");
    quizView = shadow.querySelector(".quiz-view");
    settingsView = shadow.querySelector(".settings-view");
    rateInput = shadow.querySelector("#cx-video-rate");
    applyRateButton = shadow.querySelector(".apply-rate");
    soundCheckbox = shadow.querySelector('[data-setting="soundOn"]');
    quizEntryButton = shadow.querySelector(".quiz-entry");
    aiProviderSelect = shadow.querySelector("#cx-ai-provider");
    aiAutoSubmitCheckbox = shadow.querySelector('[data-ai-setting="autoSubmit"]');
    aiAutoNextCheckbox = shadow.querySelector('[data-ai-setting="autoNext"]');
    aiAutoStartCheckbox = shadow.querySelector('[data-ai-setting="autoStart"]');
    aiStartButton = shadow.querySelector(".ai-start");
    aiStopButton = shadow.querySelector(".ai-stop");
    aiCopyButton = shadow.querySelector(".ai-copy");
    aiOpenButton = shadow.querySelector(".ai-open");
    aiLogElement = shadow.querySelector("[data-ai-log]");
    aiStatusElement = shadow.querySelector("[data-ai-status]");
    syncAiSettings();

    launcher.addEventListener("click", () => {
      if (suppressLauncherClick) {
        suppressLauncherClick = false;
        return;
      }
      const isOpen = !shadow.querySelector(".popup").hidden;
      shadow.querySelector(".popup").hidden = isOpen;
      launcher.setAttribute("aria-expanded", String(!isOpen));
      if (!isOpen) {
        updatePopupPlacement();
        updatePanel();
      }
    });

    shadow.querySelector(".close").addEventListener("click", () => {
      shadow.querySelector(".popup").hidden = true;
      launcher.setAttribute("aria-expanded", "false");
      launcher.focus();
    });

    function selectTab(tab) {
      const showPlayer = tab === "player";
      const showQuiz = tab === "quiz";
      const showSettings = tab === "settings";

      playerTab.setAttribute("aria-selected", String(showPlayer));
      quizTab.setAttribute("aria-selected", String(showQuiz));
      settingsTab.setAttribute("aria-selected", String(showSettings));
      playerView.hidden = !showPlayer;
      quizView.hidden = !showQuiz;
      settingsView.hidden = !showSettings;

      if (!showQuiz) {
        updatePopupPlacement();
      }
    }

    playerTab.addEventListener("click", () => selectTab("player"));
    quizTab.addEventListener("click", () => {
      selectTab("quiz");
      if (settings.aiAutoStart && !aiRunning) {
        void autoStartQuiz();
      }
    });
    settingsTab.addEventListener("click", () => selectTab("settings"));

    shadow.querySelectorAll("[data-setting]").forEach((checkbox) => {
      const settingName = checkbox.dataset.setting;
      checkbox.checked = settings[settingName];
      checkbox.addEventListener("change", () => {
        settings[settingName] = checkbox.checked;
        const saved = saveSettings();
        if (settingName === "autoPlay" && checkbox.checked) {
          const video = findVideo();
          if (video) {
            resetAutoPlayState(video);
            attemptAutoPlay(video);
          }
        }
        if (settingName === "soundOn") {
          const video = findVideo();
          if (video) {
            setSoundOn(video, checkbox.checked);
            updatePanel();
          }
        }
        if (settingName === "autoNext") {
          syncAiSettings();
        }
        if (saved) {
          setStatus("设置已更新");
        }
      });
    });

    aiProviderSelect.addEventListener("change", () => {
      settings.aiProvider = aiProviderSelect.value;
      saveSettings();
      aiLog(`答题模型已切换为 ${AI_NAME[settings.aiProvider]}`);
    });

    aiAutoSubmitCheckbox.addEventListener("change", () => {
      settings.aiAutoSubmit = aiAutoSubmitCheckbox.checked;
      saveSettings();
      aiLog(aiAutoSubmitCheckbox.checked ? "已开启自动提交" : "已关闭自动提交");
    });

    aiAutoNextCheckbox.addEventListener("change", () => {
      settings.autoNext = aiAutoNextCheckbox.checked;
      saveSettings();
      syncSettingCheckboxes();
      aiLog(aiAutoNextCheckbox.checked ? "提交后将自动进入下一节" : "提交后不再自动切换章节");
    });

    aiAutoStartCheckbox.addEventListener("change", () => {
      settings.aiAutoStart = aiAutoStartCheckbox.checked;
      saveSettings();
      aiLog(aiAutoStartCheckbox.checked ? "进入测验后将自动开始答题" : "已关闭自动答题");
    });

    aiOpenButton.addEventListener("click", async () => {
      if (!ensureAiWindow(settings.aiProvider)) return;
      if (!settings.aiAutoStart || aiRunning || !detectQuizState().active) return;
      aiLog("等待 AI 窗口就绪后自动开始答题…");
      const epoch = aiRunEpoch;
      if (await waitAiReady(settings.aiProvider, 45000)) {
        if (aiRunEpoch !== epoch) return;
        void autoStartQuiz();
      } else {
        aiLog("AI 窗口未就绪：登录后点击“开始AI答题”", "err");
      }
    });
    aiStartButton.addEventListener("click", () => {
      void runAiAnswering();
    });
    aiStopButton.addEventListener("click", () => {
      if (!aiRunning) {
        aiLog("当前没有进行中的答题任务");
        return;
      }
      aiCancelled = true;
      aiLog("已请求停止（进行中的 AI 请求会等返回后结束）");
    });
    aiCopyButton.addEventListener("click", copyPrompts);

    playButton.addEventListener("click", async () => {
      const video = findVideo();
      if (!video) {
        setStatus("暂未检测到可控制的视频");
        return;
      }

      if (video.paused) {
        try {
          await video.play();
          setStatus("正在播放");
        } catch (error) {
          setStatus(getPlaybackErrorMessage(error, false));
        }
      } else {
        video.pause();
        setStatus("已暂停");
      }
      updatePanel();
    });

    soundButton.addEventListener("click", () => {
      const video = findVideo();
      if (!video) {
        setStatus("暂未检测到可控制的视频");
        return;
      }

      const turnOn = video.muted;
      setSoundOn(video, turnOn);
      settings.soundOn = turnOn;
      if (soundCheckbox) {
        soundCheckbox.checked = turnOn;
      }
      saveSettings();
      setStatus(turnOn ? "声音已开启" : "视频已静音");
      updatePanel();
    });

    quizEntryButton.addEventListener("click", () => {
      const control = findQuizEntryControl();
      if (!control) {
        quizEntryControl = null;
        setStatus("没找到可用的“去作答”入口，请手动打开测验");
        updatePanel();
        return;
      }

      setStatus("正在打开测验，进入后可在“答题”页签自动作答");
      control.click();
    });

    rateInput.value = String(settings.playbackRate);
    function applyRateFromInput() {
      const rate = Number(rateInput.value);
      if (
        !Number.isFinite(rate) ||
        rate < minPlaybackRate ||
        rate > maxPlaybackRate
      ) {
        setStatus(`倍速需在 ${minPlaybackRate}x 到 ${maxPlaybackRate}x 之间`);
        return;
      }

      settings.playbackRate = rate;
      const video = findVideo();
      const saved = saveSettings();
      if (!video) {
        if (saved) {
          setStatus(`已设置为 ${rate}x，检测到视频后应用`);
        }
        return;
      }

      const applied = applyPlaybackRate(video, rate);
      if (saved) {
        setStatus(
          applied
            ? `播放速度已调整为 ${rate}x`
            : `播放器未接受 ${rate}x，请尝试其他倍速`
        );
      }
    }

    rateInput.addEventListener("change", applyRateFromInput);
    rateInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        applyRateFromInput();
      }
    });
    shadow.querySelector(".apply-rate").addEventListener("click", applyRateFromInput);

    uiWindow.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !shadow.querySelector(".popup").hidden) {
        shadow.querySelector(".popup").hidden = true;
        launcher.setAttribute("aria-expanded", "false");
      }
    });

    uiDocument.documentElement.append(host);
    window.addEventListener("pagehide", () => {
      if (host && host.isConnected) {
        host.remove();
      }
    }, { once: true });
    const bounds = getVideoBounds(video);
    const initialLeft = bounds
      ? bounds.right - launcher.offsetWidth - 12
      : uiWindow.innerWidth - launcher.offsetWidth - 24;
    const initialTop =
      bounds && bounds.top >= launcher.offsetHeight + 24
        ? bounds.top - launcher.offsetHeight - 12
        : bounds
          ? bounds.top + 12
          : 24;
    host.style.left = `${initialLeft}px`;
    host.style.top = `${initialTop}px`;
    moveHost(Number.parseFloat(host.style.left), Number.parseFloat(host.style.top));
    attachDragHandlers();
    if (settingsLoadWarning) {
      setStatus(settingsLoadWarning);
    } else {
      updatePanel();
    }
  }

  let dragState;
  let suppressLauncherClick = false;

  function updatePopupPlacement() {
    if (!shadow || !launcher) {
      return;
    }

    const popup = shadow.querySelector(".popup");
    const launcherRect = launcher.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const roomAbove = launcherRect.top - 12;
    const roomBelow = uiWindow.innerHeight - launcherRect.bottom - 12;
    const useAbove = roomAbove >= 260 && roomAbove > roomBelow;
    const availableHeight = Math.max(220, Math.floor(useAbove ? roomAbove : roomBelow));

    popup.classList.toggle("above", useAbove);
    popup.style.maxHeight = `${availableHeight}px`;
    popup.classList.toggle(
      "align-right",
      launcherRect.left > uiWindow.innerWidth / 2
    );
  }

  function moveHost(left, top) {
    if (!host || !launcher) {
      return;
    }

    const margin = 12;
    const maxLeft = Math.max(margin, uiWindow.innerWidth - launcher.offsetWidth - margin);
    const maxTop = Math.max(margin, uiWindow.innerHeight - launcher.offsetHeight - margin);
    host.style.left = `${Math.min(Math.max(margin, left), maxLeft)}px`;
    host.style.top = `${Math.min(Math.max(margin, top), maxTop)}px`;
    updatePopupPlacement();
  }

  function attachDragHandlers() {
    const header = shadow.querySelector(".header");
    const startDrag = (event) => {
      if (
        event.button !== 0 ||
        (event.target instanceof Element && event.target.closest(".close"))
      ) {
        return;
      }

      const rect = host.getBoundingClientRect();
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
        moved: false
      };
      if (event.currentTarget.setPointerCapture) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    };

    launcher.addEventListener("pointerdown", startDrag);
    header.addEventListener("pointerdown", startDrag);
    uiWindow.addEventListener("pointermove", (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) {
        return;
      }

      const deltaX = event.clientX - dragState.startX;
      const deltaY = event.clientY - dragState.startY;
      if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) {
        dragState.moved = true;
      }
      moveHost(dragState.left + deltaX, dragState.top + deltaY);
    });

    const endDrag = (event) => {
      if (dragState && event.pointerId === dragState.pointerId) {
        suppressLauncherClick = dragState.moved;
        dragState = undefined;
      }
    };
    uiWindow.addEventListener("pointerup", endDrag);
    uiWindow.addEventListener("pointercancel", endDrag);
    uiWindow.addEventListener("resize", () => {
      if (host) {
        moveHost(host.getBoundingClientRect().left, host.getBoundingClientRect().top);
      }
    });
  }

  function scan() {
    if (host) {
      // 心跳：让其他 frame 实例知道这块面板还在被管理
      host.setAttribute(panelAliveKey, String(Date.now()));
    }
    const videos = document.querySelectorAll("video");
    videos.forEach(bindVideo);

    const quiz = detectQuizState();
    if (quiz.active) {
      if (!wasOnQuizPage) {
        wasOnQuizPage = true;
        quizPanelAutoOpened = false;
      }
      quizEntryControl = null;
      createPanel(null);
      if (shadow && !quizPanelAutoOpened) {
        quizPanelAutoOpened = true;
        openQuizTabInPanel();
        maybeAutoStartAi();
      }
      updatePanel();
      return;
    }
    quizPanelAutoOpened = false;
    if (maybeAdvanceFromCompletedTask()) return;
    if (maybeAdvanceCompletedTaskPoint()) return;

    const video = findVideo();
    if (video) {
      if (wasOnQuizPage) {
        // 从测验页回到视频页：立即重新接管，不等下一次媒体事件
        wasOnQuizPage = false;
        resetAutoPlayState(video);
        applyPlaybackRate(video, settings.playbackRate);
        setStatus("已回到视频页，继续自动播放");
      }
      // 「去作答」入口只在不播放时找，避免每 1.5 秒全页扫描
      const now = Date.now();
      if (!video.paused && !video.ended) {
        quizEntryControl = null;
      } else if (now - lastQuizEntryScan > 3000) {
        lastQuizEntryScan = now;
        quizEntryControl = findQuizEntryControl();
      }
      createPanel(video);
      if (!initializedVideos.has(video)) {
        initializedVideos.add(video);
        applyPlaybackRate(video, settings.playbackRate);
      }
      // 用户开过声音，且视频已经在播放：保持有声
      if (settings.soundOn && !video.paused && video.muted && canUnmuteSafely()) {
        setSoundOn(video, true);
      }
      attemptAutoPlay(video);
    } else {
      quizEntryControl = null;
      // 没有视频时顺手清掉失效的旧面板，避免留下点不动的悬浮球
      const stalePanel = uiDocument.getElementById(panelId);
      if (!host && stalePanel && isPanelStale(stalePanel)) {
        stalePanel.remove();
      }
    }
    updatePanel();
  }

  // 被浏览器自动播放策略拦下后，用户第一次与页面交互时立刻补一次播放
  function retryBlockedAutoPlay(event) {
    if (!hasBlockedAutoPlay) {
      return;
    }
    if (host && event.composedPath && event.composedPath().includes(host)) {
      return;
    }
    const video = findVideo();
    if (!video) {
      return;
    }
    const state = autoPlayStates.get(video);
    if (state && state.phase === "blocked") {
      hasBlockedAutoPlay = false;
      resetAutoPlayState(video);
      attemptAutoPlay(video);
    }
  }

  // DeepSeek / 豆包页面：只运行“提问-抓取回答”这一半，不加载视频与测验面板
  const pageHost = location.hostname;
  if (/(^|\.)deepseek\.com$/i.test(pageHost)) {
    initAiSide("deepseek");
    return;
  }
  if (/(^|\.)doubao\.com$/i.test(pageHost)) {
    initAiSide("doubao");
    return;
  }

  for (const target of new Set([window, uiWindow])) {
    target.addEventListener("pointerdown", retryBlockedAutoPlay, true);
    target.addEventListener("keydown", retryBlockedAutoPlay, true);
  }

  installMediaGuards();

  new MutationObserver(scan).observe(document.documentElement, {
    childList: true,
    subtree: true
  });
  scan();
  // 轮询兜底：视频换源、播放器延迟初始化等场景下继续尝试自动播放
  window.setInterval(scan, 1500);
})();
