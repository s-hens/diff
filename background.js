const api = typeof browser !== "undefined" ? browser : chrome;

const STORAGE_KEY = "reloadDiffState";
const SETTLE_DELAY_MS = 800;
const STEP_DELAY_MS = 250;
const MAX_CAPTURE_HEIGHT_CSS = 8000;
const STEP_TIMEOUT_MS = 15000;

const MIN_CAPTURE_INTERVAL_MS = 600;
const CAPTURE_RETRY_DELAY_MS = 750;
const MAX_CAPTURE_RETRIES = 2;

let lastCaptureAt = 0;
let latestResults = [];
let progressWindowId = null;

function callApi(fn, ...args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      const maybePromise = fn(...args, (result) => {
        if (settled) return;
        settled = true;
        const err = api.runtime?.lastError;
        if (err) {
          reject(new Error(err.message));
        } else {
          resolve(result);
        }
      });

      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (res) => {
            if (!settled) {
              settled = true;
              resolve(res);
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        );
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

async function getState() {
  const res = await callApi(api.storage.local.get.bind(api.storage.local), STORAGE_KEY);
  return res?.[STORAGE_KEY] || { status: "idle" };
}

async function setState(patch) {
  const current = await getState();
  const next = { ...current, ...patch };
  await callApi(api.storage.local.set.bind(api.storage.local), { [STORAGE_KEY]: next });
  return next;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms.`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Failed converting stitched image to data URL."));
    reader.readAsDataURL(blob);
  });
}

async function waitForCaptureSlot() {
  const now = Date.now();
  const elapsed = now - lastCaptureAt;
  if (elapsed < MIN_CAPTURE_INTERVAL_MS) {
    await sleep(MIN_CAPTURE_INTERVAL_MS - elapsed);
  }
}

async function captureVisibleTab(windowId) {
  for (let attempt = 0; attempt <= MAX_CAPTURE_RETRIES; attempt++) {
    await waitForCaptureSlot();
    lastCaptureAt = Date.now();

    try {
      const dataUrl = await callApi(
        api.tabs.captureVisibleTab.bind(api.tabs),
        windowId,
        { format: "png" }
      );
      if (!dataUrl) {
        throw new Error("Empty screenshot returned.");
      }
      return dataUrl;
    } catch (err) {
      const msg = err?.message || String(err);
      const isQuotaError = msg.includes("MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND");
      if (!isQuotaError || attempt === MAX_CAPTURE_RETRIES) {
        throw err;
      }
      await sleep(CAPTURE_RETRY_DELAY_MS * (attempt + 1));
    }
  }
}

async function execInTab(tabId, func, args = []) {
  const results = await callApi(api.scripting.executeScript.bind(api.scripting), {
    target: { tabId },
    func,
    args
  });
  return results?.[0]?.result;
}

async function getPageMetrics(tabId) {
  return execInTab(
    tabId,
    (maxHeight) => {
      const doc = document.documentElement;
      const body = document.body;
      const scrollHeight = Math.max(
        doc.scrollHeight,
        body ? body.scrollHeight : 0,
        window.innerHeight
      );
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        targetHeight: Math.min(scrollHeight, maxHeight),
        dpr: window.devicePixelRatio || 1,
        originalScrollY: window.scrollY
      };
    },
    [MAX_CAPTURE_HEIGHT_CSS]
  );
}

async function scrollToY(tabId, y) {
  await execInTab(
    tabId,
    (targetY) => {
      window.scrollTo({ top: targetY, left: 0, behavior: "instant" });
    },
    [y]
  );
}

async function activateTab(tabId) {
  await callApi(api.tabs.update.bind(api.tabs), tabId, { active: true });
  await sleep(150);
}

async function captureFullPage(tabId, windowId) {
  await activateTab(tabId);
  const metrics = await withTimeout(getPageMetrics(tabId), STEP_TIMEOUT_MS, "Reading page size");
  const { viewportHeight, targetHeight, originalScrollY } = metrics;

  const positions = [];
  for (let y = 0; y < targetHeight; y += viewportHeight) {
    positions.push(y);
  }
  if (positions.length === 0) positions.push(0);

  const slices = [];
  try {
    for (let i = 0; i < positions.length; i++) {
      await activateTab(tabId);
      const y = positions[i];
      await withTimeout(scrollToY(tabId, y), STEP_TIMEOUT_MS, "Scrolling page");
      await sleep(STEP_DELAY_MS);

      const actualY = await withTimeout(
        execInTab(tabId, () => window.scrollY),
        STEP_TIMEOUT_MS,
        "Checking scroll position"
      );

      const dataUrl = await withTimeout(
        captureVisibleTab(windowId),
        STEP_TIMEOUT_MS,
        "Capturing viewport slice"
      );

      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);

      slices.push({
        bitmap,
        actualY,
        isLast: i === positions.length - 1
      });
    }

    const scale = slices[0].bitmap.width / metrics.viewportWidth;
    const totalWidth = slices[0].bitmap.width;
    const totalHeight = Math.round(targetHeight * scale);

    const canvas = new OffscreenCanvas(totalWidth, totalHeight);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    for (const slice of slices) {
      const destY = Math.round(slice.actualY * scale);
      const maxSliceHeightPx = totalHeight - destY;
      const drawHeightPx = Math.min(slice.bitmap.height, maxSliceHeightPx);

      const overlapCss = Math.max(0, slice.actualY + viewportHeight - targetHeight);
      const srcTopPx = slice.isLast && overlapCss > 0
        ? Math.min(slice.bitmap.height - 1, Math.round(overlapCss * scale))
        : 0;
      const srcHeightPx = Math.max(1, Math.min(slice.bitmap.height - srcTopPx, drawHeightPx));

      ctx.drawImage(
        slice.bitmap,
        0,
        srcTopPx,
        slice.bitmap.width,
        srcHeightPx,
        0,
        destY,
        totalWidth,
        srcHeightPx
      );
      slice.bitmap.close();
    }

    const outBlob = await canvas.convertToBlob({ type: "image/png" });
    return await blobToDataUrl(outBlob);
  } finally {
    for (const s of slices) {
      try { s.bitmap.close(); } catch {}
    }
    try {
      await scrollToY(tabId, originalScrollY);
    } catch {}
  }
}

async function reloadTabHard(tabId) {
  await callApi(api.tabs.reload.bind(api.tabs), tabId, { bypassCache: true });
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      api.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("Timed out waiting for tab reload to finish."));
    }, timeoutMs);

    function onUpdated(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        api.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    api.tabs.onUpdated.addListener(onUpdated);
  });
}

async function dataUrlToRgba(dataUrl, targetWidth, targetHeight) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);

  const width = targetWidth ?? bitmap.width;
  const height = targetHeight ?? bitmap.height;

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  return {
    width,
    height,
    data: ctx.getImageData(0, 0, width, height).data
  };
}

async function computeDiffPercentage(dataUrl1, dataUrl2, threshold = 10) {
  const first = await dataUrlToRgba(dataUrl1);
  const second = await dataUrlToRgba(dataUrl2, first.width, first.height);

  const len = Math.min(first.data.length, second.data.length);
  const totalPixels = first.width * first.height;
  let diffPixels = 0;

  for (let i = 0; i < len; i += 4) {
    const dr = Math.abs(first.data[i] - second.data[i]);
    const dg = Math.abs(first.data[i + 1] - second.data[i + 1]);
    const db = Math.abs(first.data[i + 2] - second.data[i + 2]);
    const da = Math.abs(first.data[i + 3] - second.data[i + 3]);

    if (dr > threshold || dg > threshold || db > threshold || da > threshold) {
      diffPixels++;
    }
  }

  return Number(((diffPixels / totalPixels) * 100).toFixed(2));
}

function isCapturableUrl(url = "") {
  return /^https?:\/\//i.test(url);
}

async function resolveTargetTabs({ mode, tab, tabId, groupId, windowId }) {
  if (mode === "group") {
    if (typeof groupId !== "number" || groupId < 0) {
      throw new Error("Please select a valid tab group.");
    }
    const tabs = await callApi(api.tabs.query.bind(api.tabs), { groupId, windowId });
    if (!tabs || tabs.length === 0) {
      throw new Error("No tabs found in the selected tab group.");
    }
    return {
      tabs,
      targetWindowId: windowId ?? tabs[0].windowId
    };
  }

  let resolvedTab = tab;
  if (!resolvedTab && typeof tabId === "number") {
    resolvedTab = await callApi(api.tabs.get.bind(api.tabs), tabId);
  }
  if (!resolvedTab?.id || resolvedTab.windowId == null) {
    throw new Error("No active tab found.");
  }
  return {
    tabs: [resolvedTab],
    targetWindowId: resolvedTab.windowId
  };
}

async function processSingleTab(targetTab, targetWindowId, index, total, mode, groupLabel) {
  const labelPrefix = mode === "group" ? `[${index + 1}/${total}] ` : "";
  const tabTitle = targetTab.title || targetTab.url || `Tab ${targetTab.id}`;
  const tabUrl = targetTab.url || "";

  if (!isCapturableUrl(tabUrl)) {
    return {
      tabId: targetTab.id,
      title: tabTitle,
      url: tabUrl,
      groupLabel,
      skipped: true,
      error: "Skipped unsupported browser/internal URL.",
      diffPercent: null,
      beforeDataUrl: null,
      afterDataUrl: null
    };
  }

  await setState({
    status: "capturing_before",
    progressText: `${labelPrefix}Capturing before reload: ${tabTitle}`,
    currentTabIndex: index + 1,
    totalTabs: total
  });
  const beforeDataUrl = await captureFullPage(targetTab.id, targetWindowId);

  await setState({
    status: "reloading",
    progressText: `${labelPrefix}Hard refreshing: ${tabTitle}`
  });
  const completePromise = waitForTabComplete(targetTab.id);
  await reloadTabHard(targetTab.id);
  await completePromise;
  await sleep(SETTLE_DELAY_MS);

  await setState({
    status: "capturing_after",
    progressText: `${labelPrefix}Capturing after reload: ${tabTitle}`
  });
  const afterDataUrl = await captureFullPage(targetTab.id, targetWindowId);

  await setState({
    status: "comparing",
    progressText: `${labelPrefix}Comparing pixels: ${tabTitle}`
  });
  const diffPercent = await computeDiffPercentage(beforeDataUrl, afterDataUrl);

  return {
    tabId: targetTab.id,
    title: tabTitle,
    url: tabUrl,
    groupLabel,
    skipped: false,
    error: null,
    diffPercent,
    beforeDataUrl,
    afterDataUrl
  };
}

async function startComparison(options) {
  const mode = options?.mode === "group" ? "group" : "tab";
  const { tabs, targetWindowId } = await resolveTargetTabs({
    mode,
    tab: options?.tab,
    tabId: options?.tabId,
    groupId: options?.groupId,
    windowId: options?.windowId
  });

  let groupLabel = "";
  if (mode === "group" && api.tabGroups?.get) {
    try {
      const grp = await callApi(api.tabGroups.get.bind(api.tabGroups), options.groupId);
      groupLabel = grp?.title ? `${grp.title} (#${options.groupId})` : `Group #${options.groupId}`;
    } catch {
      groupLabel = `Group #${options.groupId}`;
    }
  }

  latestResults = [];

  await setState({
    status: "capturing_before",
    mode,
    groupId: mode === "group" ? options.groupId : null,
    groupLabel,
    url: mode === "tab" ? (tabs[0]?.url || "") : groupLabel,
    error: null,
    diffPercent: null,
    hasScreenshots: false,
    currentTabIndex: 0,
    totalTabs: tabs.length,
    progressText: `Starting ${mode === "group" ? "tab group" : "tab"} comparison...`,
    resultsSummary: []
  });

  for (let i = 0; i < tabs.length; i++) {
    const entry = await processSingleTab(tabs[i], targetWindowId, i, tabs.length, mode, groupLabel);
    latestResults.push(entry);

    const validEntries = latestResults.filter((r) => !r.skipped && typeof r.diffPercent === "number");
    const singleDiff = mode === "tab" && validEntries[0] ? validEntries[0].diffPercent : null;

    await setState({
      hasScreenshots: validEntries.length > 0,
      diffPercent: singleDiff,
      resultsSummary: latestResults.map((r, idx) => ({
        index: idx,
        title: r.title,
        url: r.url,
        skipped: r.skipped,
        error: r.error,
        diffPercent: r.diffPercent,
        hasScreenshots: !r.skipped && Boolean(r.beforeDataUrl && r.afterDataUrl)
      }))
    });
  }

  const validResults = latestResults.filter((r) => !r.skipped && typeof r.diffPercent === "number");
  if (validResults.length === 0) {
    throw new Error("No capturable tabs were processed (check that tabs are http/https pages).");
  }

  await setState({
    status: "done",
    diffPercent: mode === "tab" ? validResults[0].diffPercent : null,
    hasScreenshots: true,
    progressText: mode === "group"
      ? `Completed ${validResults.length} of ${tabs.length} tab(s) in ${groupLabel}.`
      : "Comparison complete.",
    completedAt: new Date().toISOString()
  });
}

async function listWindowGroups(windowId) {
  if (!api.tabGroups?.query) {
    return [];
  }
  const query = typeof windowId === "number" ? { windowId } : {};
  return await callApi(api.tabGroups.query.bind(api.tabGroups), query);
}

async function openOrFocusProgressWindow(clickedTab) {
  if (typeof progressWindowId === "number") {
    try {
      const existing = await callApi(api.windows.get.bind(api.windows), progressWindowId);
      if (existing && typeof existing.id === "number") {
        await callApi(api.windows.update.bind(api.windows), existing.id, { focused: true });
        return;
      }
    } catch {
      progressWindowId = null;
    }
  }

  const params = new URLSearchParams();
  if (clickedTab?.windowId != null) params.set("windowId", String(clickedTab.windowId));
  if (clickedTab?.id != null) params.set("tabId", String(clickedTab.id));
  if (typeof clickedTab?.groupId === "number" && clickedTab.groupId >= 0) {
    params.set("groupId", String(clickedTab.groupId));
  }

  const url = `${api.runtime.getURL("progress.html")}?${params.toString()}`;
  const created = await callApi(api.windows.create.bind(api.windows), {
    url,
    type: "popup",
    width: 390,
    height: 470
  });
  if (created && typeof created.id === "number") {
    progressWindowId = created.id;
  }
}

if (api.windows?.onRemoved) {
  api.windows.onRemoved.addListener((closedWindowId) => {
    if (closedWindowId === progressWindowId) {
      progressWindowId = null;
    }
  });
}

api.action.onClicked.addListener(async (clickedTab) => {
  await openOrFocusProgressWindow(clickedTab);
});

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_GROUPS") {
    listWindowGroups(message.windowId)
      .then((groups) => sendResponse({ ok: true, groups }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === "START_DIFF") {
    startComparison(message)
      .then(() => sendResponse({ ok: true }))
      .catch(async (err) => {
        await setState({ status: "error", error: err.message });
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  if (message?.type === "GET_STATE") {
    getState()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === "GET_SCREENSHOTS") {
    const idx = typeof message.index === "number" ? message.index : 0;
    const item = latestResults[idx] || latestResults.find((r) => !r.skipped) || null;
    sendResponse({
      ok: true,
      result: item,
      results: latestResults.map((r, i) => ({
        index: i,
        title: r.title,
        url: r.url,
        skipped: r.skipped,
        error: r.error,
        diffPercent: r.diffPercent,
        hasScreenshots: !r.skipped && Boolean(r.beforeDataUrl && r.afterDataUrl)
      }))
    });
    return false;
  }
});