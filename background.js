const STORAGE_KEY = "reloadDiffState";
const SETTLE_DELAY_MS = 800;
const STEP_DELAY_MS = 250;
const MAX_CAPTURE_HEIGHT_CSS = 8000;
const STEP_TIMEOUT_MS = 15000;

// Keep large image data URLs in memory instead of chrome.storage.local
let latestScreenshots = {
  beforeDataUrl: null,
  afterDataUrl: null
};

async function setState(patch) {
  const current = await getState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

async function getState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  return res[STORAGE_KEY] || { status: "idle" };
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

function captureVisibleTab(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else if (!dataUrl) {
        reject(new Error("Empty screenshot returned."));
      } else {
        resolve(dataUrl);
      }
    });
  });
}

async function getPageMetrics(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (maxHeight) => {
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
    args: [MAX_CAPTURE_HEIGHT_CSS]
  });
  return result;
}

async function scrollToY(tabId, y) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (targetY) => {
      window.scrollTo({ top: targetY, left: 0, behavior: "instant" });
    },
    args: [y]
  });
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
        chrome.scripting.executeScript({
          target: { tabId },
          func: () => window.scrollY
        }).then(([{ result }]) => result),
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
        isLast: i === positions.length - 1,
        remainingCssHeight: Math.max(1, targetHeight - actualY)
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
      const drawHeightPx = slice.isLast
        ? Math.min(slice.bitmap.height, maxSliceHeightPx)
        : Math.min(slice.bitmap.height, maxSliceHeightPx);

      // If scrolled near bottom, crop the top portion of the bitmap that was already captured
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

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Failed converting stitched image to data URL."));
    reader.readAsDataURL(blob);
  });
}

function reloadTabHard(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.reload(tabId, { bypassCache: true }, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("Timed out waiting for tab reload to finish."));
    }, timeoutMs);

    function onUpdated(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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