const STORAGE_KEY = "reloadDiffState";
const SETTLE_DELAY_MS = 800;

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

function captureTab(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!dataUrl) {
        reject(new Error("Empty screenshot returned."));
        return;
      }
      resolve(dataUrl);
    });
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  await setState({
    status: "capturing_before",
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || "",
    error: null,
    diffPercent: null
  });

  const beforeDataUrl = await captureTab(tab.windowId);

  await setState({
    status: "reloading",
    beforeDataUrl
  });

  const completePromise = waitForTabComplete(tab.id);
  await reloadTabHard(tab.id);
  await completePromise;
  await sleep(SETTLE_DELAY_MS);

  await setState({ status: "capturing_after" });
  const afterDataUrl = await captureTab(tab.windowId);

  await setState({ status: "comparing", afterDataUrl });
  const diffPercent = await computeDiffPercentage(beforeDataUrl, afterDataUrl);

  await setState({
    status: "done",
    diffPercent,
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
});