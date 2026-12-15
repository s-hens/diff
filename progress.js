const api = typeof browser !== "undefined" ? browser : chrome;

const runBtn = document.getElementById("runBtn");
const viewShotsBtn = document.getElementById("viewShotsBtn");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");
const groupSummaryEl = document.getElementById("groupSummary");
const groupSelect = document.getElementById("groupSelect");
const modeRadios = Array.from(document.querySelectorAll('input[name="mode"]'));

const searchParams = new URLSearchParams(window.location.search);
const sourceWindowId = searchParams.get("windowId") ? Number(searchParams.get("windowId")) : null;
const initialTabId = searchParams.get("tabId") ? Number(searchParams.get("tabId")) : null;
const initialGroupId = searchParams.get("groupId") ? Number(searchParams.get("groupId")) : null;

const STATUS_LABELS = {
  idle: "Ready.",
  capturing_before: "1/4 Capturing initial full-page screenshot...",
  reloading: "2/4 Hard refreshing tab...",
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

function getSelectedMode() {
  return modeRadios.find((r) => r.checked)?.value || "tab";
}

function syncModeUI() {
  const isGroup = getSelectedMode() === "group";
  groupSelect.style.display = isGroup ? "block" : "none";
}

async function loadTabGroups() {
  groupSelect.innerHTML = "";
  const res = await callApi(api.runtime.sendMessage.bind(api.runtime), {
    type: "GET_GROUPS",
    windowId: sourceWindowId
  });

  const groups = res?.groups || [];
  if (groups.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No tab groups found in this window";
    groupSelect.appendChild(opt);
    return;
  }

  for (const g of groups) {
    const opt = document.createElement("option");
    opt.value = String(g.id);
    opt.textContent = g.title ? `${g.title} (${g.color})` : `Group #${g.id} (${g.color})`;
    if (initialGroupId === g.id) {
      opt.selected = true;
    }
    groupSelect.appendChild(opt);
  }
}

function renderGroupSummary(state) {
  groupSummaryEl.innerHTML = "";
  if (state.mode !== "group" || !Array.isArray(state.resultsSummary)) return;

  for (const item of state.resultsSummary) {
    const row = document.createElement("div");
    if (item.skipped) {
      row.textContent = `${item.title}: skipped (${item.error || "unsupported URL"})`;
    } else if (typeof item.diffPercent === "number") {
      row.textContent = `${item.title}: ${item.diffPercent}% different`;
    } else {
      row.textContent = `${item.title}: in progress...`;
    }
    groupSummaryEl.appendChild(row);
  }
}

function renderState(state) {
  if (!state) return;

  const busy = [
    "capturing_before",
    "reloading",
    "capturing_after",
    "comparing"
  ].includes(state.status);

  runBtn.disabled = busy;
  modeRadios.forEach((r) => { r.disabled = busy; });
  groupSelect.disabled = busy;

  statusEl.className = state.status === "error" ? "error" : "";
  statusEl.textContent = state.error
    ? `Error: ${state.error}`
    : state.progressText || STATUS_LABELS[state.status] || state.status;

  if (state.status === "done") {
    resultEl.textContent = state.mode === "group"
      ? "Group comparison complete."
      : (typeof state.diffPercent === "number" ? `${state.diffPercent}% difference detected.` : "Comparison complete.");
    viewShotsBtn.style.display = state.hasScreenshots ? "block" : "none";
  } else {
    resultEl.textContent = "";
    viewShotsBtn.style.display = "none";
  }

  renderGroupSummary(state);
}

async function pollState() {
  const res = await callApi(api.runtime.sendMessage.bind(api.runtime), { type: "GET_STATE" });
  if (res?.ok && res.state) {
    renderState(res.state);
  }
}

modeRadios.forEach((radio) => {
  radio.addEventListener("change", syncModeUI);
});

runBtn.addEventListener("click", async () => {
  const mode = getSelectedMode();
  const groupId = mode === "group" ? Number(groupSelect.value) : null;

  let targetTab = null;
  if (typeof initialTabId === "number" && !Number.isNaN(initialTabId)) {
    try {
      targetTab = await callApi(api.tabs.get.bind(api.tabs), initialTabId);
    } catch {
      targetTab = null;
    }
  }

  if (!targetTab) {
    const query = typeof sourceWindowId === "number" && !Number.isNaN(sourceWindowId)
      ? { active: true, windowId: sourceWindowId }
      : { active: true, currentWindow: true };
    const tabs = await callApi(api.tabs.query.bind(api.tabs), query);
    targetTab = tabs?.[0] || null;
  }

  if (!targetTab) {
    statusEl.className = "error";
    statusEl.textContent = "Could not find a target tab.";
    return;
  }

  runBtn.disabled = true;
  viewShotsBtn.style.display = "none";
  resultEl.textContent = "";
  groupSummaryEl.innerHTML = "";
  statusEl.textContent = STATUS_LABELS.capturing_before;

  await callApi(api.runtime.sendMessage.bind(api.runtime), {
    type: "START_DIFF",
    mode,
    tab: targetTab,
    tabId: targetTab.id,
    groupId,
    windowId: targetTab.windowId
  });
  await pollState();
});

viewShotsBtn.addEventListener("click", async () => {
  const url = api.runtime.getURL("viewer.html");
  await callApi(api.tabs.create.bind(api.tabs), { url });
  window.close();
});

api.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.reloadDiffState) {
    renderState(changes.reloadDiffState.newValue);
  }
});

(async () => {
  await loadTabGroups();
  syncModeUI();
  await pollState();
})();

const timer = setInterval(pollState, 500);
window.addEventListener("unload", () => clearInterval(timer));