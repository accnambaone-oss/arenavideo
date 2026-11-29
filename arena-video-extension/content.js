(() => {
  // Bumped whenever the page-side automation changes. The side panel compares this with
  // its own copy so a tab still running an older injected script is reported instead of
  // silently hanging the workflow.
  const BUILD = 9;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const isVisible = el => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const norm = s => (s || '').replace(/\s+/g, ' ').trim();
  let pendingPromptText = '';
  let abortRequested = false;

  function replyFollowingSubmittedPrompt() {
    if (!pendingPromptText) return '';
    const body = norm(document.body?.innerText || '');
    const prompt = norm(pendingPromptText);
    // Arena.ai does not expose the same assistant-message attributes as ChatGPT.
    // Anchor extraction on the unique user prompt, then collect the text that follows it.
    let end = body.lastIndexOf(prompt);
    if (end >= 0) end += prompt.length;
    else {
      // A fallback for pages that normalize or truncate long user bubbles slightly.
      const tail = prompt.slice(-110);
      const tailAt = tail.length > 50 ? body.lastIndexOf(tail) : -1;
      if (tailAt < 0) return '';
      end = tailAt + tail.length;
    }
    let answer = body.slice(end).trim();
    answer = answer.replace(/^(?:(?:max|sources?|web sources?)\s*)+/i, '').trim();
    const stopAt = [
      /\bAsk follow[ -]?up\b/i,
      /\bAsk a follow[ -]?up\b/i,
      /\bAsk anything\b/i,
      /\bMessage Arena\b/i,
      /\bRegenerate response\b/i
    ].map(re => {
      const match = re.exec(answer);
      return match ? match.index : -1;
    }).filter(i => i >= 0).sort((a, b) => a - b)[0];
    if (stopAt !== undefined) answer = answer.slice(0, stopAt).trim();
    return answer.length > 60 ? answer : '';
  }

  function findComposer() {
    const candidates = [
      ...document.querySelectorAll('textarea'),
      ...document.querySelectorAll('[contenteditable="true"]'),
      ...document.querySelectorAll('[role="textbox"]')
    ].filter(isVisible);
    return candidates.find(el => {
      const hint = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-placeholder') || ''}`.toLowerCase();
      return !/search|filter/.test(hint);
    }) || candidates[candidates.length - 1] || null;
  }

  function getLatestAssistant() {
    const roleNodes = [...document.querySelectorAll('[data-message-author-role="assistant"]')].filter(isVisible);
    if (roleNodes.length) return norm(roleNodes[roleNodes.length - 1].innerText);
    const afterPrompt = replyFollowingSubmittedPrompt();
    if (afterPrompt) return afterPrompt;
    const fallbacks = [...document.querySelectorAll('.markdown, [class*="assistant"], [class*="response"], [class*="prose"]')]
      .filter(isVisible).map(el => norm(el.innerText)).filter(t => t.length > 40);
    return fallbacks[fallbacks.length - 1] || '';
  }

  function setText(el, text) {
    el.focus();
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
      el.replaceChildren(document.createTextNode(text));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text); else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function findSendButton() {
    const buttons = [...document.querySelectorAll('button')].filter(isVisible);
    const byLabel = buttons.find(b => /send|submit/i.test(`${b.getAttribute('aria-label') || ''} ${b.title || ''}`));
    if (byLabel) return byLabel;
    return buttons.find(b => /send/i.test(norm(b.innerText))) || null;
  }

  function isBusy() {
    const buttons = [...document.querySelectorAll('button')].filter(isVisible);
    // Only an actual stop/cancel control means "still generating". Word-boundary the
    // label check so unrelated controls (e.g. "Pause animations" in settings) do not
    // keep the workflow stuck in a running state after the response has finished.
    if (buttons.some(b => /\b(stop|cancel|interrupt)\b/i.test(`${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.innerText || ''}`.trim()))) return true;
    const busyMarkers = [...document.querySelectorAll('[aria-busy="true"], [data-state="streaming"], [data-testid*="stop" i], button[aria-label*="stop" i], button[title*="stop" i]')];
    return busyMarkers.some(isVisible);
  }

  function isContextFull() {
    const text = norm(document.body?.innerText || '');
    return /context window full|start a new chat with an automatic summary|more context available in every chat/i.test(text);
  }

  async function openNewChat() {
    const targets = [...document.querySelectorAll('button, a, [role="button"]')].filter(isVisible);
    const button = targets.find(el => /new chat/i.test(`${el.getAttribute('aria-label') || ''} ${el.title || ''} ${el.innerText || ''}`));
    if (!button) throw new Error('Could not find ChatGPT’s New chat control. Open a new chat manually, then resume.');
    const oldUrl = location.href;
    const oldReply = getLatestAssistant();
    button.click();
    const started = Date.now();
    while (Date.now() - started < 20000) {
      await sleep(700);
      const currentReply = getLatestAssistant();
      const newConversation = location.href !== oldUrl || !currentReply || currentReply !== oldReply;
      if (!isContextFull() && findComposer() && newConversation) return { ok: true };
    }
    throw new Error('ChatGPT did not finish opening a fresh chat. No generation was re-submitted; open New chat manually and resume.');
  }

  async function attachImages(imageFiles = []) {
    if (!imageFiles.length) return;
    let input = [...document.querySelectorAll('input[type="file"]')].find(el => !el.disabled && /image|png|jpeg|webp/i.test(el.accept || ''));
    if (!input) {
      const attachButton = [...document.querySelectorAll('button')].find(b => isVisible(b) && /attach|upload|add files|add photos/i.test(`${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.innerText || ''}`));
      if (attachButton) { attachButton.click(); await sleep(400); }
      input = [...document.querySelectorAll('input[type="file"]')].find(el => !el.disabled && /image|png|jpeg|webp/i.test(el.accept || ''));
    }
    if (!input) throw new Error('Could not find ChatGPT’s image-upload input. Attach the reference images manually or reload the ChatGPT tab and try again.');
    const transfer = new DataTransfer();
    for (const image of imageFiles) {
      if (!image?.dataUrl) continue;
      const blob = await (await fetch(image.dataUrl)).blob();
      transfer.items.add(new File([blob], image.name || 'reference.jpg', { type: blob.type || 'image/jpeg' }));
    }
    if (!transfer.files.length) return;
    input.files = transfer.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(900);
  }

  async function sendPrompt(text, imageFiles = []) {
    const before = getLatestAssistant();
    if (imageFiles?.length) await attachImages(imageFiles);
    const composer = findComposer();
    if (!composer) throw new Error('Could not find the page composer. Make sure the Arena.ai or ChatGPT page is fully loaded and signed in.');
    pendingPromptText = text;
    setText(composer, text);
    await sleep(500);
    const send = findSendButton();
    if (send && !send.disabled) send.click();
    else {
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      composer.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
    return { before };
  }

  function replyComplete(text, before, requiredMarkers, isArena) {
    if (!text || text === before) return false;
    // Text must have finished arriving: treat the answer itself as the signal, not the
    // page's Stop button. Arena has been observed keeping a stale Stop/spinner control
    // mounted long after the response is done, which used to freeze the workflow.
    if (requiredMarkers.length) return requiredMarkers.every(marker => text.includes(marker));
    // ChatGPT's Stop control is a trustworthy signal, so require it to disappear.
    if (!isArena) return !isBusy();
    // Arena can leave a stale Stop/spinner mounted after the answer is finished, so the
    // stillness of the reply text (enforced by the caller's stability window) is the
    // completion signal. Requiring "not busy" here is what used to hang the workflow.
    return true;
  }

  async function waitForReply({ before = '', timeoutMs = 240000, completionMarkers = [] } = {}) {
    const started = Date.now();
    abortRequested = false;
    const isArena = location.hostname.includes('arena.ai');
    const requiredMarkers = Array.isArray(completionMarkers) ? completionMarkers.filter(marker => typeof marker === 'string' && marker.length) : [];
    // Stability window: the reply must stop changing. Closing markers are authoritative
    // on Arena, so they get the shortest window; streamed prose needs a little longer.
    const stabilityMs = requiredMarkers.length ? 1200 : isArena ? 6000 : 4500;
    let last = '';
    let stableAt = 0;
    let sawMarkerOnlyReply = false;
    while (Date.now() - started < timeoutMs) {
      await sleep(1200);
      if (abortRequested) return { aborted: true, text: last };
      const current = getLatestAssistant();
      if (!current) continue;
      if (current !== last) {
        last = current;
        stableAt = Date.now();
        continue;
      }
      if (!stableAt) stableAt = Date.now();
      if (Date.now() - stableAt < stabilityMs) continue;
      // The prompt was echoed into the page before the answer landed, so a reply that
      // merely repeats it is not a finished response yet. Keep waiting briefly and let
      // the timeout explain what was missing.
      if (norm(current) === norm(pendingPromptText || '')) { sawMarkerOnlyReply = true; continue; }
      if (replyComplete(current, before, requiredMarkers, isArena)) return { text: current, busy: isBusy() };
    }
    const markerHint = requiredMarkers.length ? ` Still missing: ${requiredMarkers.join(', ')}.` : '';
    const hint = sawMarkerOnlyReply ? ' The page only shows the submitted prompt; the assistant reply never appeared.' : '';
    throw new Error(`Timed out waiting for a complete, stable assistant response.${markerHint}${hint} Check the page; it may still be generating or the site response format may have changed.`);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'CHAT_CONTEXT_STATE') {
      sendResponse({ ok: true, contextFull: isContextFull(), composerFound: !!findComposer() });
      return;
    }
    if (message?.type === 'OPEN_NEW_CHAT') {
      openNewChat().then(() => sendResponse({ ok: true })).catch(e => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (message?.type === 'PAGE_INFO') {
      sendResponse({ ok: true, build: BUILD, title: document.title, url: location.href, composerFound: !!findComposer() });
      return;
    }
    if (message?.type === 'SEND_PROMPT') {
      sendPrompt(message.text, message.imageFiles || []).then(result => sendResponse({ ok: true, before: result.before })).catch(e => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (message?.type === 'WAIT_REPLY') {
      waitForReply(message).then(result => sendResponse({ ok: true, ...result })).catch(e => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (message?.type === 'PING') {
      sendResponse({ ok: true, build: BUILD });
      return;
    }
    if (message?.type === 'ABORT_WAIT') {
      abortRequested = true;
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === 'LATEST_REPLY') {
      sendResponse({ ok: true, text: getLatestAssistant(), busy: isBusy() });
      return;
    }
  });
})();
