const STORAGE_KEY = "reloadDiffState";
const THRESHOLD = 10;

const runBtn = document.getElementById("runBtn");
const viewShotsBtn = document.getElementById("viewShotsBtn");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");
const screenshotsView = document.getElementById("screenshotsView");
const beforeImg = document.getElementById("beforeImg");
const afterImg = document.getElementById("afterImg");
const diffCanvas = document.getElementById("diffCanvas");

const STATUS_LABELS = {
  idle: "Ready.",
  capturing_before: "1/4 Capturing initial full-page screenshot...",
  reloading: "2/4 Hard refreshing tab (bypassing cache)...",
  capturing_after: "3/4 Capturing post-reload full-page screenshot...",
  comparing: "4/4 Comparing pixels...",
  done: "Comparison complete.",
  error: "Error occurred."
};

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode screenshot image."));
    img.src = src;
  });
}

async function renderHighlightedDiff(beforeDataUrl, afterDataUrl, threshold = THRESHOLD) {
  const [img1, img2] = await Promise.all([
    loadImage(beforeDataUrl),
    loadImage(afterDataUrl)
  ]);

  const width = Math.min(img1.width, img2.width);
  const height = Math.min(img1.height, img2.height);

  const tempCanvas1 = document.createElement("canvas");
  tempCanvas1.width = width;
  tempCanvas1.height = height;
  const ctx1 = tempCanvas1.getContext("2d");
  ctx1.drawImage(img1, 0, 0, width, height);
  const data1 = ctx1.getImageData(0, 0, width, height).data;

  diffCanvas.width = width;
  diffCanvas.height = height;
  const diffCtx = diffCanvas.getContext("2d");
  diffCtx.drawImage(img2, 0, 0, width, height);

  const outImageData = diffCtx.getImageData(0, 0, width, height);
  const out = outImageData.data;

  for (let i = 0; i < out.length; i += 4) {
    const dr = Math.abs(data1[i] - out[i]);
    const dg = Math.abs(data1[i + 1] - out[i + 1]);
    const db = Math.abs(data1[i + 2] - out[i + 2]);
    const da = Math.abs(data1[i + 3] - out[i + 3]);

    if (dr > threshold || dg > threshold || db > threshold || da > threshold) {
      out[i] = Math.round(0.5 * out[i] + 0.5 * 255);
      out[i + 1] = Math.round(0.5 * out[i + 1] + 0.5 * 255);
      out[i + 2] = Math.round(0.5 * out[i + 2] + 0.5 * 0);
    }
  }

  diffCtx.putImageData(outImageData, 0, 0);
}

function renderState(state) {
  const busy = [
    "capturing_before",
    "reloading",
    "capturing_after",
    "comparing"
  ].includes(state.status);

  runBtn.disabled = busy;
  statusEl.className = state.status === "error" ? "error" : "";
  statusEl.textContent = state.error
    ? `Error: ${state.error}`
    : STATUS_LABELS[state.status] || state.status;

  if (state.status === "done" && typeof state.diffPercent === "number") {
    resultEl.textContent = `They are ${state.diffPercent}% different.`;
    viewShotsBtn.style.display = state.hasScreenshots ? "block" : "none";
  } else {
    resultEl.textContent = "";
    viewShotsBtn.style.display = "none";
    screenshotsView.style.display = "none";
  }
}

async function refreshUI() {
  const res = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (res?.ok) {
    renderState(res.state);
  }
}

runBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  runBtn.disabled = true;
  viewShotsBtn.style.display = "none";
  screenshotsView.style.display = "none";
  statusEl.textContent = STATUS_LABELS.capturing_before;
  resultEl.textContent = "";

  await chrome.runtime.sendMessage({ type: "START_DIFF", tab });
  await refreshUI();
});

viewShotsBtn.addEventListener("click", async () => {
  statusEl.className = "";
  statusEl.textContent = "Loading screenshots...";

  const res = await chrome.runtime.sendMessage({ type: "GET_SCREENSHOTS" });
  const shots = res?.screenshots;

  if (!shots?.beforeDataUrl || !shots?.afterDataUrl) {
    statusEl.className = "error";
    statusEl.textContent =
      "Screenshots are no longer in memory (service worker restarted). Run a comparison again.";
    return;
  }

  beforeImg.src = shots.beforeDataUrl;
  afterImg.src = shots.afterDataUrl;
  screenshotsView.style.display = "block";

  await renderHighlightedDiff(shots.beforeDataUrl, shots.afterDataUrl);
  statusEl.textContent = "Comparison complete.";
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.reloadDiffState) {
    renderState(changes.reloadDiffState.newValue);
  }
});

refreshUI();