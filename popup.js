const api = typeof browser !== "undefined" ? browser : chrome;
const STORAGE_KEY = "reloadDiffState";

const runBtn = document.getElementById("runBtn");
const viewShotsBtn = document.getElementById("viewShotsBtn");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");

const STATUS_LABELS = {
  idle: "Ready.",
  capturing_before: "1/4 Capturing initial full-page screenshot...",
  reloading: "2/4 Hard refreshing...",
  capturing_after: "3/4 Capturing post-reload full-page screenshot...",
  comparing: "4/4 Comparing pixels...",
  done: "Comparison complete.",
  error: "Error occurred."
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
    resultEl.textContent = `${state.diffPercent}% difference detected.`;
    viewShotsBtn.style.display = state.hasScreenshots ? "block" : "none";
  } else {
    resultEl.textContent = "";
    viewShotsBtn.style.display = "none";
  }
}

async function refreshUI() {
  const res = await callApi(api.runtime.sendMessage.bind(api.runtime), { type: "GET_STATE" });
  if (res?.ok) {
    renderState(res.state);
  }
}

runBtn.addEventListener("click", async () => {
  const tabs = await callApi(api.tabs.query.bind(api.tabs), {
    active: true,
    currentWindow: true
  });
  const tab = tabs?.[0];
  if (!tab) return;

  runBtn.disabled = true;
  viewShotsBtn.style.display = "none";
  statusEl.textContent = STATUS_LABELS.capturing_before;
  resultEl.textContent = "";

  await callApi(api.runtime.sendMessage.bind(api.runtime), { type: "START_DIFF", tab });
  await refreshUI();
});

viewShotsBtn.addEventListener("click", async () => {
  const url = api.runtime.getURL("viewer.html");
  await callApi(api.tabs.create.bind(api.tabs), { url });
});

api.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.reloadDiffState) {
    renderState(changes.reloadDiffState.newValue);
  }
});

refreshUI();