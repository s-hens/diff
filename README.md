# Diff

This is a browser extension designed to help with visual testing during WordPress updates. It is compatible with Chromium-based browsers (Chrome, Brave, Microsoft Edge, etc.) and Firefox. It was created with help from Gemini AI.

## How to download
1. Download this repo as a zip.
2. Extract the files anywhere you want them on your computer. Make sure the files are nested inside just one folder. I named mine diff. The file structure should look like this:
```
└── diff/
    ├── background.js
    ├── manifest.json
    ├── progress.html
    ├── progress.js
    ├── README.md
    ├── viewer.html
    └── viewer.js
```

## How to install on Chromium-based browsers

1. Go to chrome://extensions (or brave://extensions, edge://extensions, etc. as the case may be).
2. Switch on Developer mode.
3. Click Load unpacked, and select the diff/ folder itself.

## How to install on Firefox

1. Go to about:debugging.
2. Click on This Firefox.
3. Click Load Temporary Add-on..., open the diff/ folder, and select manifest.json.

Note: In Firefox, you will have to re-add this extension each time you start a new browser session.

## How to use

1. Open the site you are working on. You may open one tab, or open several pages in a tab group.
2. In another tab, perform the update you are testing.
3. Return to the tab/group with the site loaded. Open the extension, select Current Tab or Tab Group, then click the big pink Capture, Refresh, & Compare button.
4. The extension will do the following for each tab selected:
    1. Take a full-page screenshot of the tab.
    2. Hard refresh the tab.
    3. Take a second full-page screenshot.
    4. Compare the two screenshots.
    5. Output % difference and show you the screenshots with changed areas highlighted.