# Regression tests

Headless checks for the two failure modes that made the side panel stay on **Running**
after Arena.ai had already answered:

- `content-wait.mjs` — runs the real `content.js` against a jsdom page and asserts the reply
  tracker resolves when Arena is done even with a stale Stop button on screen, refuses to
  resolve while text is still streaming or a required closing marker is missing, and can be
  aborted mid-wait.
- `sidepanel-flow.mjs` — drives `sidepanel.js` with a stubbed `chrome` API and asserts the
  workflow ends in an idle, clickable state, that an out-of-date content script is reported
  instead of hung on, and that Stop releases an in-flight wait and the status-check countdown.

```bash
cd tests && npm install && npm test
```

These are development-only; the shipped extension is the `arena-video-extension` folder.
