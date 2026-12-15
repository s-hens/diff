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

let latestScreenshots = {
  beforeDataUrl: null,
  afterDataUrl: null
};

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

async function captureFullPage(tabId, windowId) {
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

async function startComparison(tab) {
  if (!tab?.id || tab.windowId == null) {
    throw new Error("No active tab found.");
  }

  latestScreenshots = { beforeDataUrl: null, afterDataUrl: null };

  await setState({
    status: "capturing_before",
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || "",
    error: null,
    diffPercent: null,
    hasScreenshots: false
  });

  const beforeDataUrl = await captureFullPage(tab.id, tab.windowId);
  latestScreenshots.beforeDataUrl = beforeDataUrl;

  await setState({
    status: "reloading",
    hasScreenshots: true
  });

  const completePromise = waitForTabComplete(tab.id);
  await reloadTabHard(tab.id);
  await completePromise;
  await sleep(SETTLE_DELAY_MS);

  await setState({ status: "capturing_after" });
  const afterDataUrl = await captureFullPage(tab.id, tab.windowId);
  latestScreenshots.afterDataUrl = afterDataUrl;

  await setState({ status: "comparing" });
  const diffPercent = await computeDiffPercentage(beforeDataUrl, afterDataUrl);

  await setState({
    status: "done",
    diffPercent,
    hasScreenshots: true,
    completedAt: new Date().toISOString()
  });
}

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "START_DIFF") {
    startComparison(message.tab)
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
    sendResponse({ ok: true, screenshots: latestScreenshots });
    return false;
  }
});