// Regression tests for the page-side reply tracker (arena-video-extension/content.js).
// The bug these cover: Arena finished its answer but left a stale Stop button mounted, so
// the old "not busy" check never fired and the side panel stayed on "Running" forever.
//
//   npm install && node content-wait.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'arena-video-extension');
const SRC = path.join(EXT, 'content.js');

function makePage({ host = 'arena.ai', prompt, replyHtml, staleStopButton }) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="thread">
      <div class="user">${prompt}</div>
      <div id="answer">${replyHtml}</div>
    </div>
    <button id="send" aria-label="Send">Send</button>
    ${staleStopButton ? '<button id="staleStop" aria-label="Stop"><svg></svg></button>' : ''}
    <div id="composer" contenteditable="true" role="textbox"></div>
  </body></html>`, { url: `https://${host}/c/abc`, pretendToBeVisual: true, runScripts: 'outside-only' });

  const listeners = [];
  Object.defineProperty(dom.window, 'chrome', {
    configurable: true,
    value: { runtime: { onMessage: { addListener: (fn) => listeners.push(fn) }, id: 'test' } }
  });
  // jsdom has no layout; make everything look visible like a real page.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetWidth', { get() { return 100; }, configurable: true });
  // jsdom has no innerText; emulate it the way it behaves in Chrome (block breaks + <br>).
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      const text = this.textContent || '';
      return text.replace(/\s+/g, ' ').trim();
    }
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', { get() { return 20; }, configurable: true });
  dom.window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 20 }]; };

  dom.window.eval(fs.readFileSync(SRC, 'utf8'));

  const send = (message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no response (handler hung)')), 20000);
    const done = (value) => { clearTimeout(timer); resolve(value); };
    // Chrome replies through sendResponse and returns true for async handlers.
    listeners.forEach(fn => fn(message, {}, done));
  });
  return { dom, send, window: dom.window };
}

const PACKAGE = 'Act as the production planner... ' + 'X'.repeat(40);

async function scenario(name, { host, reply, staleStopButton, completionMarkers }, expect) {
  const { send, window, dom } = makePage({
    host,
    prompt: PACKAGE,
    replyHtml: `<div class="markdown">${reply.replace(/\n/g, '<br>')}</div>`,
    staleStopButton
  });
  const started = Date.now();
  const result = await send({ type: 'WAIT_REPLY', before: '', timeoutMs: 20000, completionMarkers });
  const ms = Date.now() - started;
  const answer = (result?.text || result?.error || '').slice(0, 60).replace(/\s+/g, ' ');
  const verdict = result?.ok ? 'RESOLVED' : 'ERROR';
  console.log(`${verdict === expect ? 'PASS' : 'FAIL'}  ${name.padEnd(46)} ${String(ms).padStart(6)}ms  ${verdict}  ${answer}`);
  window.close(); dom.window.close();
  return verdict === expect;
}

const fullReply = `Here is the plan.\n[[SERIES_PACKAGE_BEGIN]]\nStory: a lighthouse keeper.\n[[SERIES_PACKAGE_END]]`;

const results = [];
// The exact reported bug: Arena has finished (closing marker on the page) but a stale Stop
// button stays mounted. This used to wait until the 5-minute timeout.
results.push(await scenario('Arena done + stale Stop button (markers)', {
  host: 'arena.ai', reply: fullReply, staleStopButton: true,
  completionMarkers: ['[[SERIES_PACKAGE_END]]']
}, 'RESOLVED'));

results.push(await scenario('Arena done + stale Stop (no markers requested)', {
  host: 'arena.ai', reply: 'A finished answer that is long enough to be real. '.repeat(3),
  staleStopButton: true, completionMarkers: []
}, 'RESOLVED'));

results.push(await scenario('ChatGPT done, no stop button (no markers)', {
  host: 'chatgpt.com', reply: 'REFERENCE_STATUS: COMPLETE — assets ready. '.repeat(3),
  staleStopButton: false, completionMarkers: []
}, 'RESOLVED'));

// Regression guard: an unfinished answer must NOT be reported as complete.
const partial = 'Work in progress...\n[[SERIES_PACKAGE_BEGIN]]\nStory so far...';
const { send, window, dom } = makePage({ host: 'arena.ai', prompt: PACKAGE, replyHtml: `<div class="markdown">${partial.replace(/\n/g, '<br>')}</div>`, staleStopButton: true });
const t0 = Date.now();
const partialResult = await send({ type: 'WAIT_REPLY', before: '', timeoutMs: 5000, completionMarkers: ['[[SERIES_PACKAGE_END]]'] });
const waited = Date.now() - t0;
const okPartial = !partialResult.ok && waited >= 4500;
console.log(`${okPartial ? 'PASS' : 'FAIL'}  ${'Missing closing marker must NOT resolve'.padEnd(46)} ${String(waited).padStart(6)}ms  ${partialResult.ok ? 'RESOLVED(!)' : 'ERROR'}`);
results.push(okPartial);

// Stop must cut an in-flight wait short.
const p2 = makePage({ host: 'arena.ai', prompt: PACKAGE, replyHtml: '<div class="markdown">Still generating…</div>', staleStopButton: true });
const waiting = p2.send({ type: 'WAIT_REPLY', before: '', timeoutMs: 60000, completionMarkers: ['[[SERIES_PACKAGE_END]]'] });
await new Promise(r => setTimeout(r, 1500));
await p2.send({ type: 'ABORT_WAIT' });
const abortStart = Date.now();
const aborted = await waiting;
const abortMs = Date.now() - abortStart;
const okAbort = aborted?.aborted === true && abortMs < 3000;
console.log(`${okAbort ? 'PASS' : 'FAIL'}  ${'ABORT_WAIT releases an in-flight wait'.padEnd(46)} ${String(abortMs).padStart(6)}ms  ${aborted?.aborted ? 'ABORTED' : 'still waiting'}`);
results.push(okAbort);

// Streamed text that Keeps growing must not be treated as finished.
const grow = makePage({ host: 'arena.ai', prompt: PACKAGE, replyHtml: '<div class="markdown" id="stream">The director begins…</div>', staleStopButton: true });
let words = 0;
const growTimer = setInterval(() => {
  words++; grow.dom.window.document.getElementById('stream').textContent += ` beat ${words} of the scene,`;
}, 800);
const t1 = Date.now();
const streaming = await grow.send({ type: 'WAIT_REPLY', before: '', timeoutMs: 9000, completionMarkers: [] });
clearInterval(growTimer);
const streamMs = Date.now() - t1;
const okStream = !streaming.ok && streamMs >= 8500;
console.log(`${okStream ? 'PASS' : 'FAIL'}  ${'Growing stream must NOT resolve early'.padEnd(46)} ${String(streamMs).padStart(6)}ms  ${streaming.ok ? 'RESOLVED(!)' : 'ERROR'}`);
results.push(okStream);

// A page that only echoes the prompt (answer lost) must time out and say why.
const echo = makePage({ host: 'arena.ai', prompt: PACKAGE, replyHtml: '', staleStopButton: false });
const t2 = Date.now();
const echoed = await echo.send({ type: 'WAIT_REPLY', before: '', timeoutMs: 5000, completionMarkers: ['[[SERIES_PACKAGE_END]]'] });
const echoMs = Date.now() - t2;
const okEcho = !echoed.ok && echoMs >= 4500;
console.log(`${okEcho ? 'PASS' : 'FAIL'}  ${'Missing reply times out with a reason'.padEnd(46)} ${String(echoMs).padStart(6)}ms  ${echoed.ok ? 'RESOLVED(!)' : 'ERROR'}`);
results.push(okEcho);

// ChatGPT still showing Stop = still generating: do not advance.
const busyChat = makePage({ host: 'chatgpt.com', prompt: PACKAGE, replyHtml: '<div class="markdown">REFERENCE_STATUS: COMPLETE partial…</div>', staleStopButton: true });
const t3 = Date.now();
const busyResult = await busyChat.send({ type: 'WAIT_REPLY', before: '', timeoutMs: 6000, completionMarkers: [] });
const busyMs = Date.now() - t3;
const okBusy = !busyResult.ok && busyMs >= 5500;
console.log(`${okBusy ? 'PASS' : 'FAIL'}  ${'ChatGPT Stop visible = still running'.padEnd(46)} ${String(busyMs).padStart(6)}ms  ${busyResult.ok ? 'RESOLVED(!)' : 'ERROR'}`);
results.push(okBusy);

console.log(results.every(Boolean) ? '\nALL PASS' : '\nFAILURES');
process.exit(results.every(Boolean) ? 0 : 1);
