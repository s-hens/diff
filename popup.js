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
  statusEl.textContent = STATUS_LABELS.capturing_before;
  resultEl.textContent = "";

  await chrome.runtime.sendMessage({ type: "START_DIFF", tab });
  await refreshUI();
});

viewShotsBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("viewer.html") });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.reloadDiffState) {
    renderState(changes.reloadDiffState.newValue);
  }
});

refreshUI();