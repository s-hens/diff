const runBtn = document.getElementById("runBtn");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");

const STATUS_LABELS = {
  idle: "Ready.",
  capturing_before: "1/4 Capturing initial screenshot...",
  reloading: "2/4 Hard refreshing tab (bypassing cache)...",
  capturing_after: "3/4 Capturing post-reload screenshot...",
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
    resultEl.textContent = `They are ${state.diffPercent}% different.`;
  } else {
    resultEl.textContent = "";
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
  statusEl.textContent = STATUS_LABELS.capturing_before;
  resultEl.textContent = "";

  await chrome.runtime.sendMessage({ type: "START_DIFF", tab });
  await refreshUI();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.reloadDiffState) {
    renderState(changes.reloadDiffState.newValue);
  }
});

refreshUI();