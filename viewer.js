const api = typeof browser !== "undefined" ? browser : chrome;
const THRESHOLD = 10;

const summaryEl = document.getElementById("summary");
const metaEl = document.getElementById("meta");
const messageEl = document.getElementById("message");
const gridEl = document.getElementById("grid");
const beforeImg = document.getElementById("beforeImg");
const afterImg = document.getElementById("afterImg");
const diffCanvas = document.getElementById("diffCanvas");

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

async function init() {
  const [stateRes, shotsRes] = await Promise.all([
    callApi(api.runtime.sendMessage.bind(api.runtime), { type: "GET_STATE" }),
    callApi(api.runtime.sendMessage.bind(api.runtime), { type: "GET_SCREENSHOTS" })
  ]);

  const state = stateRes?.state || {};
  const shots = shotsRes?.screenshots || {};

  if (typeof state.diffPercent === "number") {
    summaryEl.textContent = `${state.diffPercent}% difference detected.`;
  } else {
    summaryEl.textContent = "Screenshot Diff Viewer";
  }

  metaEl.textContent = state.url ? `Page: ${state.url}` : "";

  if (!shots.beforeDataUrl || !shots.afterDataUrl) {
    messageEl.className = "message error";
    messageEl.textContent =
      "Screenshots are not currently in memory (the background script may have restarted). Return to the page and run a comparison again.";
    gridEl.style.display = "none";
    return;
  }

  messageEl.textContent = "Rendering screenshots and pixel diff...";
  beforeImg.src = shots.beforeDataUrl;
  afterImg.src = shots.afterDataUrl;

  await renderHighlightedDiff(shots.beforeDataUrl, shots.afterDataUrl);

  messageEl.style.display = "none";
  gridEl.style.display = "grid";
}

init().catch((err) => {
  messageEl.className = "message error";
  messageEl.textContent = `Failed to load viewer: ${err.message}`;
});