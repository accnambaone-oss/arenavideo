// Smoke tests for the side panel state machine (arena-video-extension/sidepanel.js):
// it must always come back to an idle, clickable state and Stop must release a wait.
//
//   npm install && node sidepanel-flow.mjs
import fs from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'arena-video-extension');

function makePanel({ build = 9 } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', e => errors.push(String(e.detail || e.message)));
  virtualConsole.on('error', e => errors.push(String(e)));

  const queues = { 1: [], 2: [] };
  const log = [];

  const chrome = {
    runtime: {
      sendMessage: async (m) => {
        if (m.type === 'GET_SITE_TAB') return { ok: true, tabId: m.site === 'arena' ? 1 : 2 };
        if (m.type === 'OPEN_OR_FOCUS') return { ok: true };
        throw new Error('unexpected runtime message ' + m.type);
      }
    },
    tabs: {
      sendMessage: async (tabId, m) => {
        log.push(`${tabId}:${m.type}`);
        if (m.type === 'PAGE_INFO') return { ok: true, build, composerFound: true, title: 't', url: 'https://x/' };
        if (m.type === 'PING') return { ok: true, build };
        if (m.type === 'ABORT_WAIT') { log.push(`${tabId}:ABORT`); return { ok: true }; }
        if (m.type === 'CHAT_CONTEXT_STATE') return { ok: true, contextFull: false, composerFound: true };
        if (m.type === 'SEND_PROMPT') return { ok: true, before: '' };
        if (m.type === 'WAIT_REPLY') {
          const next = queues[tabId].shift();
          if (!next) return new Promise(() => {}); // simulate a page that never answers
          return { ok: true, text: next };
        }
        return { ok: true };
      }
    },
    storage: { local: { get: (d, cb) => cb({}), set: () => {}, remove: () => {} } }
  };

  const html = fs.readFileSync(path.join(EXT, 'sidepanel.html'), 'utf8')
    .replace('<script src="sidepanel.js"></script>', '')
    .replace('<link rel="stylesheet" href="sidepanel.css">', '');
  const dom = new JSDOM(html, {
    url: 'chrome-extension://test/sidepanel.html',
    runScripts: 'dangerously',
    resources: 'usable',
    virtualConsole,
    beforeParse(window) {
      window.chrome = chrome;
      window.navigator.clipboard = { writeText: async () => {} };
      window.createImageBitmap = async () => { throw new Error('not used'); };
    }
  });
  const script = dom.window.document.createElement('script');
  script.textContent = fs.readFileSync(path.join(EXT, 'sidepanel.js'), 'utf8');
  dom.window.document.body.append(script);
  return { dom, queues, log, errors, window: dom.window };
}

const until = async (fn, ms = 15000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const value = fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
};

const read = (w) => ({
  state: w.document.getElementById('state').textContent,
  status: w.document.getElementById('statusText').textContent,
  progress: w.document.getElementById('progress').textContent,
  startDisabled: w.document.getElementById('start').disabled,
  stopDisabled: w.document.getElementById('stop').disabled,
  items: [...w.document.querySelectorAll('.prompt-title')].map(e => e.textContent)
});

const PACKAGE = '[[SERIES_PACKAGE_BEGIN]]\n' + 'Story: a lighthouse keeper and the last signal. '.repeat(12) + '\n[[SERIES_PACKAGE_END]]';
const CLIP = '[[CLIP_PROMPT_1_BEGIN]]\n' + 'A slow push-in on the lamp room, 30 seconds, 9:16, single practical light. '.repeat(4) + '\n[[CLIP_PROMPT_1_END]]';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → ${detail}`}`);
  if (!ok) failures++;
};

// ---- 1. full happy path -----------------------------------------------------------
{
  const panel = makePanel();
  await new Promise(r => panel.dom.window.addEventListener('load', r));
  const w = panel.dom.window;
  w.document.getElementById('mode').value = 'standalone';
  w.document.getElementById('episodes').value = '1';
  w.document.getElementById('topic').value = 'A lighthouse keeper story';
  panel.queues[1].push(PACKAGE, CLIP);
  panel.queues[2].push('REFERENCE_STATUS: COMPLETE — creator asset id hf-123', 'GENERATION_STATUS: COMPLETE — job id j-9');
  w.document.getElementById('start').click();

  const done = await until(() => ['Complete', 'Error', 'Ready'].includes(read(w).state) && read(w).items.length >= 3 && read(w).state !== 'Running', 20000);
  const view = read(w);
  check('workflow reaches Complete', view.state === 'Complete', JSON.stringify(view));
  check('panel buttons reset after finishing', view.startDisabled === false && view.stopDisabled === true, JSON.stringify(view));
  check('progress timer stopped when idle', !/\d+s$/.test(view.progress), view.progress);
  check('captured plan + clip prompt shown', view.items.includes('CONCISE REFERENCE PLAN') && view.items.some(i => i.startsWith('EPISODE 1')), view.items.join('|'));
  check('no uncaught script errors', panel.errors.length === 0, panel.errors.join(' ; '));
  w.close();
}

// ---- 2. stale content script is reported, not hung --------------------------------
{
  const panel = makePanel({ build: 8 });
  await new Promise(r => panel.dom.window.addEventListener('load', r));
  const w = panel.dom.window;
  w.document.getElementById('topic').value = 'anything';
  w.document.getElementById('start').click();
  await until(() => read(w).state === 'Error', 6000);
  const view = read(w);
  check('stale page script → clear Error, not Running', view.state === 'Error' && /older version/i.test(view.status), JSON.stringify(view));
  check('stale page script leaves panel idle', view.startDisabled === false && view.stopDisabled === true, JSON.stringify(view));
  w.close();
}

// ---- 3. Stop releases a waiting step ----------------------------------------------
{
  const panel = makePanel();
  await new Promise(r => panel.dom.window.addEventListener('load', r));
  const w = panel.dom.window;
  w.document.getElementById('mode').value = 'standalone';
  w.document.getElementById('episodes').value = '1';
  w.document.getElementById('topic').value = 'A lighthouse keeper story';
  panel.queues[1].push(PACKAGE); // then run out → WAIT_REPLY hangs, like a page that never settles
  w.document.getElementById('start').click();
  const waiting = await until(() => read(w).state === 'Running' && panel.log.includes('1:WAIT_REPLY'), 8000);
  check('panel is Running while waiting', !!waiting, JSON.stringify(read(w)) + ' log=' + panel.log.join(','));
  const t0 = Date.now();
  w.document.getElementById('stop').click();
  const stopped = await until(() => read(w).state === 'Ready', 8000);
  const ms = Date.now() - t0;
  check('Stop returns the panel to Ready quickly', !!stopped && ms < 6000, `${ms}ms ${JSON.stringify(read(w))}`);
  check('Stop sends ABORT_WAIT to whichever tab is waiting', panel.log.some(l => /^(1|2):ABORT$/.test(l)), panel.log.join(','));
  check('stopped message is clear', /stopped/i.test(read(w).status), read(w).status);
  w.close();
}

// ---- 4. Stop during the between-checks wait -------------------------------------
{
  const panel = makePanel();
  await new Promise(r => panel.dom.window.addEventListener('load', r));
  const w = panel.dom.window;
  w.document.getElementById('mode').value = 'standalone';
  w.document.getElementById('episodes').value = '1';
  w.document.getElementById('interval').value = '90';
  w.document.getElementById('topic').value = 'A lighthouse keeper story';
  panel.queues[1].push(PACKAGE, CLIP);
  // Reference job still running → panel goes into the 90s wait before the next check.
  panel.queues[2].push('REFERENCE_STATUS: RUNNING — 3 of 6 assets done');
  w.document.getElementById('start').click();
  const inWait = await until(() => /still processing|Next check/i.test(read(w).progress + read(w).status), 15000);
  check('panel enters the between-checks wait', !!inWait, JSON.stringify(read(w)));
  check('between-checks wait shows a live countdown', /\d+m?\s*\d*s$|\d+s$/.test(read(w).progress), read(w).progress);
  const t0 = Date.now();
  w.document.getElementById('stop').click();
  const stopped = await until(() => read(w).state === 'Ready', 10000);
  const ms = Date.now() - t0;
  check('Stop interrupts the between-checks wait', !!stopped && ms < 4000, `${ms}ms ${JSON.stringify(read(w))}`);
  w.close();
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
process.exit(failures ? 1 : 0);
