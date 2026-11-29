const $ = id => document.getElementById(id);
// Must match BUILD in content.js. A mismatch means the site tab still has an older
// injected script and the workflow will hang waiting on it, so we say so up front.
const CONTENT_BUILD = 9;
let cancelled = false;
let running = false;
let activeTabId = null;
let activeStep = '';
let capturedItems = [];
let personImageData = '';
let personImageName = 'ugc-person-reference.jpg';
let chatBaseContext = '';
let chatSeriesContext = '';
let chatReferenceContext = '';
let chatTaskContext = '';
let savedSeriesDuration = 120;

let statusSince = Date.now();
let ticker = null;
let lastState = 'Ready';

function humanDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function paintProgress(progress) {
  const base = progress || activeStep || '';
  $('progress').textContent = running ? (base ? `${base} · ${humanDuration(Date.now() - statusSince)}` : humanDuration(Date.now() - statusSince)) : base;
}

function startTicker() {
  if (ticker) return;
  ticker = setInterval(() => { if (running) paintProgress($('progress').dataset.base || ''); }, 1000);
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

function setStatus(text, state = 'Ready', progress = '') {
  lastState = state;
  $('statusText').textContent = text;
  $('state').textContent = state;
  $('state').className = 'pill' + (state === 'Running' ? ' active' : state === 'Complete' ? ' done' : state === 'Error' ? ' error' : '');
  statusSince = Date.now();
  $('progress').dataset.base = progress || '';
  paintProgress(progress);
  if (state === 'Running' && running) startTicker(); else stopTicker();
}

function renderItems() {
  const box = $('prompts');
  $('copyAll').disabled = !capturedItems.length;
  if (!capturedItems.length) {
    box.innerHTML = '<p class="empty">A concise reference plan and ready-to-use clip prompts will appear here as Arena.ai returns them.</p>';
    return;
  }
  box.innerHTML = '';
  capturedItems.forEach(itemData => {
    const item = document.createElement('div'); item.className = 'prompt-item';
    const title = document.createElement('div'); title.className = 'prompt-title'; title.textContent = itemData.label;
    const body = document.createElement('div'); body.className = 'prompt-body'; body.textContent = itemData.text;
    const copy = document.createElement('button'); copy.textContent = 'Copy';
    copy.onclick = () => navigator.clipboard.writeText(itemData.text).then(() => setStatus(`${itemData.label} copied.`, running ? 'Running' : 'Ready'));
    item.append(title, body, copy); box.append(item);
  });
}

function addItem(label, text) {
  capturedItems.push({ label, text });
  renderItems();
}

async function getTab(site) {
  const response = await chrome.runtime.sendMessage({ type: 'GET_SITE_TAB', site });
  if (!response?.ok) throw new Error(`No ${site === 'arena' ? 'Arena.ai' : 'ChatGPT'} tab found. Open the site and sign in first.`);
  return response.tabId;
}

async function sendTo(tabId, message) {
  try { return await chrome.tabs.sendMessage(tabId, message); }
  catch (e) { throw new Error('Could not reach the page. Reload the site tab after installing/reloading the extension, then try again.'); }
}

// A wait that cannot be interrupted is what leaves the panel stuck on "Running" after the
// site has already answered. Race the page wait against Stop, and keep a heartbeat on the
// tab so a reloaded/navigated tab is detected instead of waited on forever.
function abortError() {
  const error = new Error('Workflow stopped.');
  error.name = 'AbortError';
  return error;
}

async function waitForReplyAbortable(tabId, request) {
  let pollId = null;
  const aborted = new Promise((_, reject) => {
    pollId = setInterval(async () => {
      if (cancelled) return reject(abortError());
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'PING' });
      } catch (e) {
        reject(new Error('The page stopped responding (it was reloaded, closed, or the extension was updated). Reload it and start again.'));
      }
    }, 3000);
  });
  try {
    return await Promise.race([sendTo(tabId, request), aborted]);
  } finally {
    clearInterval(pollId);
  }
}

async function submitAndWait(tabId, text, timeoutMs = 300000, imageFiles = [], completionMarkers = []) {
  if (cancelled) throw abortError();
  activeTabId = tabId;
  const sent = await sendTo(tabId, { type: 'SEND_PROMPT', text, imageFiles });
  if (!sent?.ok) throw new Error(sent?.error || 'Could not submit the prompt.');
  const result = await waitForReplyAbortable(tabId, { type: 'WAIT_REPLY', before: sent.before || '', timeoutMs, completionMarkers });
  if (result?.aborted || cancelled) {
    await sendTo(tabId, { type: 'ABORT_WAIT' }).catch(() => {});
    throw abortError();
  }
  if (!result?.ok) throw new Error(result?.error || 'Could not read the page response.');
  return result.text;
}

function buildChatHandoff(taskPrompt) {
  return `CHAT CONTEXT RESET — continue the existing production workflow in this new chat. Do not repeat any generation that is already submitted. Use the existing Higgsfield workspace assets/job IDs below; do not re-upload or recreate the creator/products. Perform only the CURRENT REQUEST at the end. If an active job is listed, check its status rather than submitting it again.\n\nWORKFLOW SETTINGS:\n${chatBaseContext}\n\nSERIES / PRODUCT CANON:\n${chatSeriesContext.slice(0, 5000)}\n\nHIGGSFIELD REFERENCE ASSET MAP:\n${chatReferenceContext.slice(0, 5000)}\n\nMOST RECENT JOB / STATUS:\n${chatTaskContext.slice(0, 3000)}\n\nCURRENT REQUEST:\n${taskPrompt}`;
}

async function submitChatAndWait(tabId, text, timeoutMs = 300000, imageFiles = []) {
  if (cancelled) throw abortError();
  const pageState = await sendTo(tabId, { type: 'CHAT_CONTEXT_STATE' });
  if (pageState?.contextFull) {
    setStatus('ChatGPT context is full. Opening a fresh chat and carrying over the Higgsfield references/job state…', 'Running', 'Context recovery');
    const opened = await sendTo(tabId, { type: 'OPEN_NEW_CHAT' });
    if (!opened?.ok) throw new Error(opened?.error || 'Could not open a fresh ChatGPT chat. No job was resubmitted.');
    return submitAndWait(tabId, buildChatHandoff(text), timeoutMs, imageFiles);
  }
  if (!pageState?.composerFound) throw new Error('ChatGPT composer is unavailable. No prompt was submitted; open a usable chat and resume.');
  return submitAndWait(tabId, text, timeoutMs, imageFiles);
}

function seriesPackageRequest(topic, episodes, duration, notes, mode, videoStyle, products, languageSpec) {
  const formatBrief = mode === 'standalone'
    ? `Create ${episodes} independent standalone episode(s). Each episode must have its own self-contained beginning, middle, and ending, with no shared plot or assumed story continuity. Give each episode its own clearly labeled story and episode-specific cast/locations/props; if the selected style is UGC, the same canonical creator may recur across all episodes while each story remains independent.`
    : `Create a continuous episodic series bible for ${episodes} connected episode(s). Establish an ongoing story arc and canon that must persist across episodes.`;
  const styleBrief = videoStyle === 'ugc'
    ? `This is UGC creator content. Establish one consistent on-camera creator persona, natural smartphone/selfie framing, conversational delivery, authentic everyday lighting and sound, and realistic creator-style performance. Keep the same person identity across every video. Specify one suitable wardrobe per product/video (or per episode if no products); the same outfit must be used across all clips in that video. Spoken language: ${languageSpec}. Write every spoken line in that language, with no unrequested code-switching. Keep this style distinct from cinematic film language.`
    : 'This is a cinematic micro-movie. Establish a coherent filmic visual and sound language.';
  const runtimeBrief = mode === 'standalone'
    ? 'Each standalone episode is exactly 30 seconds and uses one 30-second render.'
    : `Each continuous episode is at least ${duration} seconds. The selected runtime is authoritative and overrides any conflicting runtime notes.`;
  const productBrief = products.length
    ? `PRODUCTS — MAKE ONE VIDEO PER PRODUCT:\n${products.map((p, i) => `${i + 1}. Product: ${p.name}; Brand: ${p.brand || 'not specified'}; Official URL: ${p.url || 'search for the official brand/product page'}; Reference photos attached: ${p.images.length ? p.images.length : 'none'}`).join('\n')}\nResearch each product with Arena Search → Max. Prefer official brand/product pages and reputable sources. For each, separate confirmed features from customer benefits/inferences, cite the source URLs, flag unsupported or regulated claims, and do not transfer one product’s claims to another. Each product is assigned to its own video with one appropriate wardrobe look for the recurring creator.`
    : 'No product advertisements were supplied; create non-product story content.';
  return `Act as the production planner for Arena Video Workflow. Use Arena Chat → Search → Max. ${formatBrief} ${styleBrief} ${runtimeBrief} The video generator has a hard maximum of 30 seconds per clip.\n\nBRIEF:\n${topic}\n\n${productBrief}\n\nPRODUCTION NOTES:\n${notes || 'None supplied.'}\n\nReturn ONLY a concise reference brief between the exact marker lines [[SERIES_PACKAGE_BEGIN]] and [[SERIES_PACKAGE_END]]; target 250–450 words total unless multiple episodes/products require a few extra list lines. This is not a full series bible or screenplay. Include only: (1) a one- or two-sentence story/arc concept; (2) the minimum visual identity and continuity facts needed to keep generated clips consistent; (3) a labeled Higgsfield reference checklist with one short, ready-to-use reference prompt each for required people, locations, key props, and each listed product; label episode/product ownership clearly; and (4) for products only, concise verified facts, cautious benefit wording, source URLs, and claims to avoid. No long prose, repeated instructions, exhaustive lore, or clip prompts. Do not omit necessary reference items. Do not include text outside the markers.`;
}

function referenceCreationRequest(seriesPackage, videoStyle, personSource, mode, products, episodeCount, existingCreatorAsset) {
  const personRef = videoStyle !== 'ugc' ? '' : personSource === 'upload'
    ? 'The person reference photo is attached once during reference setup. Use it to create one canonical reusable Higgsfield creator reference/asset ID. Preserve the same face, body, hair and identity; do not substitute the person or ask for the source photo to be uploaded again in later video jobs.'
    : personSource === 'existing'
      ? `Use only the approved Higgsfield workspace creator with the exact name ${existingCreatorAsset}. Ask the Higgsfield MCP to locate and reuse this approved creator by name. Do not upload the source photo, duplicate the creator, or invent a replacement. If that exact creator name cannot be found or is ambiguous, report REFERENCE_STATUS: UNKNOWN and stop before video generation.`
      : 'Create one original fictional UGC creator, then create one reusable identity reference/asset ID from that same person. Reuse that ID for all videos; do not create replacement identities.';
  const separation = mode === 'standalone'
    ? 'For standalone episodes, keep non-UGC characters, locations, costumes, and props in separate episode-labeled reference groups. The UGC creator is intentionally shared across episodes.'
    : 'For a continuous series, create one shared canon/reference set that persists across every episode.';
  const wardrobeRefs = videoStyle === 'ugc'
    ? `After establishing the canonical creator reference once, use that exact saved Higgsfield asset ID to generate one new wardrobe-specific reference for each of the ${episodeCount} videos/episodes. Change clothing only; preserve face, body, hair, age, skin, and identity exactly. Use the wardrobe plan in the series package. Return a mapping from each episode/product to its new reusable outfit-reference ID. Do not upload the original person photo again. Each outfit reference is reused unchanged across all clips in that video.`
    : '';
  const productMap = products.length
    ? `PRODUCT REFERENCES — one product per video:\n${products.map((p, i) => `${i + 1}. ${p.name} | Brand: ${p.brand || 'not specified'} | Official URL: ${p.url || 'research official page'} | Attached photo count: ${p.images.length}`).join('\n')}\nUse each attached product photo only for its matching product. Preserve the real package/product shape and colors; do not invent or alter logos/labels. Create reusable, product-labeled reference assets.`
    : '';
  return `Use the connected Higgsfield MCP to create the reusable reference pack. ${personRef} ${separation} ${wardrobeRefs} Create canonical references for people, locations, costumes, props, and listed products. Keep the asset labels and reusable IDs/URLs available for later video jobs. Do not generate video yet or review/approve anything. When all requested references, including outfit-specific creator references, are reusable, begin with REFERENCE_STATUS: COMPLETE; otherwise use RUNNING, FAILED, or UNKNOWN with an explanation.\n\n${productMap}\n\nCONCISE REFERENCE BRIEF AND CHECKLIST:\n${seriesPackage}`;
}

function episodePlanRequest(seriesPackage, episode, episodeCount, duration, clipCount, finalClipSeconds, notes, previousEpisodePlan, mode, videoStyle, product, languageSpec) {
  const continuity = mode === 'standalone'
    ? `This is independent standalone episode ${episode} of ${episodeCount}. Give it a self-contained arc and no plot links to other episodes. Use only the references labeled for this episode, except the intentionally shared UGC creator identity if applicable.`
    : `This is episode ${episode} of an ongoing series. Carry forward unresolved story threads and character development from prior episodes. ${previousEpisodePlan ? `Prior-episode continuity context:\n${previousEpisodePlan.slice(0, 6000)}\n\n` : 'This is the opening episode; establish the central story and its forward hook.'}`;
  const style = videoStyle === 'ugc'
    ? `UGC STYLE: authentic creator-made video, same canonical creator identity in every clip. Use the outfit-specific Higgsfield reference ID created for this episode/product; do not invent a new outfit within the video. The outfit reference may differ between videos, but must remain unchanged across this video’s clips. Do not change face, body, hair, or voice. Spoken dialogue must be in ${languageSpec}, with no automatic translation or code-switching unless the selected language is mixed. Use natural smartphone/selfie camera, conversational direct-to-camera performance, realistic pauses and gestures, everyday lighting/audio.`
    : 'CINEMATIC STYLE: follow the established film language and camera/lighting canon.';
  const productBrief = product
    ? `PRODUCT FOR THIS VIDEO — exactly one product: ${product.name}; Brand: ${product.brand || 'not specified'}; Official URL: ${product.url || 'see Arena research in the canon'}. Use only the corresponding product reference and research card in the canon. Communicate verified features and realistic benefits naturally. For UGC, choose an appropriate wardrobe variation for this product video while keeping it consistent across the video’s clips. Never invent performance, health, safety, price, or guarantee claims.`
    : 'No product is assigned to this video.';
  const runtimeBrief = mode === 'standalone'
    ? 'Runtime is exactly 30 seconds: generate one 30-second clip for this standalone episode.'
    : `Runtime is at least ${duration} seconds; this runtime setting overrides conflicting durations in notes. Generate ${clipCount} sequential clips of up to 30 seconds each for a total of ${duration} seconds.`;
  const clipPlan = clipCount === 1
    ? 'Create exactly one 30-second clip prompt.'
    : `Create exactly ${clipCount} sequential clip prompts: clips 1–${clipCount - 1} are 30 seconds each; the final clip is ${finalClipSeconds} seconds.`;
  return `You are Arena.ai, the professional director, screenwriter, cinematographer, and continuity supervisor. Use Chat → Search → Max. Create the production plan for ${mode === 'standalone' ? `independent standalone episode ${episode} of ${episodeCount}` : `episode ${episode} of ${episodeCount}`}. ${runtimeBrief} Higgsfield can generate at most 30 seconds per clip. ${clipPlan}\n\nCONCISE REFERENCE BRIEF:\n${seriesPackage}\n\n${continuity}\n\n${style}\n\n${productBrief}\n\nPRODUCTION NOTES:\n${notes || 'Follow the concise reference brief above.'}\n\nFor each clip, specify its exact duration, opening image/action, time-coded beats, camera/lighting/audio, closing image/action that hands off to the next clip, and the canonical references it must use. Keep identities, wardrobe, geography, props, screen direction, color and sound consistent. Do not ask for reviews. No citations or source list.\n\nReturn a short episode heading and exactly ${clipCount} ready-to-paste clip prompts, each wrapped in its own exact marker pair: [[CLIP_PROMPT_1_BEGIN]] ... [[CLIP_PROMPT_1_END]], continuing with the matching number through ${clipCount}. Put no extra text inside a marker block except that clip's usable Higgsfield prompt. Do not create the video; ChatGPT will submit clips sequentially.`;
}

function extractLongestBlock(raw, begin, end) {
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escape(begin)}([\\s\\S]*?)${escape(end)}`, 'g');
  const matches = [...String(raw || '').matchAll(re)].map(m => (m[1] || '').trim()).filter(Boolean);
  return matches.sort((a, b) => b.length - a.length)[0] || '';
}

function extractSeriesPackage(raw) {
  const tagged = extractLongestBlock(raw, '[[SERIES_PACKAGE_BEGIN]]', '[[SERIES_PACKAGE_END]]');
  if (tagged.length >= 120) return tagged;
  let text = String(raw || '').replace(/\r/g, '').trim();
  const starts = [/^\s*SECTION\s+1\b/im, /^\s*SERIES\s+BIBLE\b/im, /^\s*SERIES\s+OVERVIEW\b/im, /^\s*REFERENCE\s+(?:PLAN|BRIEF)\b/im, /^\s*LOGLINE\b/im, /^\s*STORY\s+CONCEPT\b/im]
    .map(re => re.exec(text)?.index).filter(i => i !== undefined);
  if (!starts.length) return '';
  text = text.slice(Math.min(...starts)).trim();
  const endings = [
    'Act as the professional director, screenwriter, cinematographer, production designer, continuity supervisor, and product researcher.',
    'Return one useful, compact package between the exact marker lines',
    'Ask followup...',
    'Ask a follow-up'
  ].map(marker => text.indexOf(marker)).filter(i => i > 300);
  if (endings.length) text = text.slice(0, Math.min(...endings)).trim();
  const hasReferencePlan = /HIGGSFIELD.{0,60}REFERENCE CHECKLIST/i.test(text) && /(?:REFERENCE PROMPT|READY[- ]TO[- ]USE PROMPT)/i.test(text);
  return text.length > 500 && hasReferencePlan ? text : '';
}

function parseClipPrompts(raw, count) {
  const prompts = [];
  for (let i = 1; i <= count; i++) {
    const content = extractLongestBlock(raw, `[[CLIP_PROMPT_${i}_BEGIN]]`, `[[CLIP_PROMPT_${i}_END]]`);
    if (content.length < 80) throw new Error(`Arena.ai did not return a clearly marked prompt for clip ${i}. No video was sent for this episode. Check the Arena reply and try again.`);
    prompts.push(content);
  }
  return prompts;
}

function statusCheckInstruction(type, jobContext, episode, clip = null) {
  if (type === 'reference') {
    return `Check the current Higgsfield visual-reference creation task only. Do not create more assets unless the existing task is still pending. Do not generate any video. Do not review or approve images. Return exactly one first line: REFERENCE_STATUS: RUNNING, REFERENCE_STATUS: COMPLETE, REFERENCE_STATUS: FAILED, or REFERENCE_STATUS: UNKNOWN. COMPLETE means all requested reference assets exist and can be reused. Include labels and IDs/URLs. Context: ${jobContext.slice(0, 1500)}`;
  }
  return `Check the current Higgsfield video render for episode ${episode}, clip ${clip} only. Do not start another clip. Do not review or approve the video. Return exactly one first line: GENERATION_STATUS: RUNNING, GENERATION_STATUS: COMPLETE, GENERATION_STATUS: FAILED, or GENERATION_STATUS: UNKNOWN. COMPLETE means the render has finished, not that it was reviewed. Include the job ID and status. Context: ${jobContext.slice(0, 1500)}`;
}

function readTaskStatus(text, type) {
  const upper = String(text || '').toUpperCase();
  const key = type === 'reference' ? 'REFERENCE_STATUS' : 'GENERATION_STATUS';
  const explicit = upper.match(new RegExp(`${key}\\s*:\\s*(RUNNING|COMPLETE|FAILED|UNKNOWN)`));
  if (explicit) return explicit[1];
  if (/generation failed|render failed|job failed|reference (?:image )?creation failed|asset creation failed/.test(upper)) return 'FAILED';
  if (/still rendering|still processing|generation is running|status\s*[:=]?\s*(?:queued|processing|running)|reference.*(?:pending|processing)|asset.*(?:pending|processing)/.test(upper)) return 'RUNNING';
  if (type === 'reference' && /all (?:requested )?references (?:are )?(?:created|ready)|reference pack (?:is )?(?:complete|ready)|all reference assets (?:are )?ready/.test(upper)) return 'COMPLETE';
  if (type === 'video' && /finished rendering|render(?:ing)? is complete|generation (?:is )?complete|job completed|both generations completed/.test(upper)) return 'COMPLETE';
  return 'UNKNOWN';
}

// Waits between status checks must also notice Stop, or the panel keeps saying "Running"
// for up to the whole interval after the user has already stopped the workflow.
async function sleepUnlessStopped(ms) {
  const started = Date.now();
  while (!cancelled && Date.now() - started < ms) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, ms - (Date.now() - started))));
  }
  return !cancelled;
}

async function waitForTask(chatTab, initialReply, type, interval, episode = null, clip = null) {
  let reply = initialReply;
  let status = readTaskStatus(reply, type);
  const taskLabel = type === 'reference' ? 'Higgsfield reference pack' : `episode ${episode}, clip ${clip}`;
  chatTaskContext = `Current ${taskLabel} status: ${status}. Latest MCP/ChatGPT response:\n${reply.slice(0, 2500)}`;
  let checks = 0;
  while (!cancelled && status !== 'COMPLETE' && status !== 'FAILED') {
    checks++;
    if (checks > 120) throw new Error('Status checks exceeded two hours. Workflow paused; check the Higgsfield job manually.');
    const description = type === 'reference' ? 'reference pack' : `episode ${episode}, clip ${clip}`;
    setStatus(status === 'RUNNING' ? `Higgsfield ${description} is still processing.` : `ChatGPT did not clearly confirm ${description}; asking it to check.`, 'Running', status === 'RUNNING' ? `Next check in ${Math.round(interval / 1000)} seconds` : 'Checking status');
    if (!(await sleepUnlessStopped(interval))) break;
    reply = await submitChatAndWait(chatTab, statusCheckInstruction(type, reply, episode, clip));
    status = readTaskStatus(reply, type);
    chatTaskContext = `Current ${taskLabel} status: ${status}. Latest MCP/ChatGPT response:\n${reply.slice(0, 2500)}`;
  }
  if (cancelled) return { status: 'STOPPED', reply };
  if (status === 'FAILED') throw new Error(`Higgsfield reported a failure for ${type === 'reference' ? 'the reference pack' : `episode ${episode}, clip ${clip}`}. Workflow paused.`);
  chatTaskContext = `Most recent task completed: ${taskLabel}. Final MCP/ChatGPT response:\n${reply.slice(0, 2500)}`;
  return { status, reply };
}

function getProductEntries() {
  return [...$('productList').querySelectorAll('.product-card')].map((card, index) => ({
    index: index + 1,
    name: card.querySelector('.product-name').value.trim(),
    brand: card.querySelector('.product-brand').value.trim(),
    url: card.querySelector('.product-url').value.trim(),
    images: card._images || []
  })).filter(p => p.name || p.brand || p.url || p.images.length);
}

function updateProductMapping() {
  const isUgc = $('videoStyle').value === 'ugc';
  const products = getProductEntries();
  $('productMappingNote').textContent = products.length
    ? `${products.length} product(s) listed → one UGC video per product. This sets the video count.`
    : 'No products listed: the episode count above controls how many UGC videos are made.';
  $('episodes').disabled = isUgc && products.length > 0;
}

function addProductCard() {
  const list = $('productList');
  if (list.children.length >= 20) return setStatus('The prototype supports up to 20 listed products per workflow.', 'Error');
  const card = document.createElement('div');
  card.className = 'product-card';
  card._images = [];
  card.innerHTML = `<div class="product-card-head"><span class="product-label">PRODUCT</span><button type="button" class="product-remove">Remove</button></div><input class="product-name" type="text" placeholder="Product name (required)"><div class="product-two"><input class="product-brand" type="text" placeholder="Brand"><input class="product-url" type="url" placeholder="Official product URL"></div><label>Product reference photos (up to 3)</label><input class="product-file" type="file" accept="image/png,image/jpeg,image/webp" multiple><div class="product-images">No product photos attached.</div>`;
  list.append(card);
  card.querySelector('.product-remove').addEventListener('click', () => { card.remove(); renumberProducts(); updateProductMapping(); });
  card.querySelectorAll('.product-name,.product-brand,.product-url').forEach(input => input.addEventListener('input', updateProductMapping));
  card.querySelector('.product-file').addEventListener('change', async event => {
    const files = [...(event.target.files || [])].slice(0, 3);
    const label = card.querySelector('.product-images');
    label.textContent = 'Preparing product reference photos…';
    try {
      card._images = await Promise.all(files.map(async (file, i) => ({ name: `product-${[...list.children].indexOf(card) + 1}-ref-${i + 1}.jpg`, dataUrl: await preparePersonImage(file) })));
      label.textContent = card._images.length ? `${card._images.length} product photo(s) ready.` : 'No product photos attached.';
      updateProductMapping();
    } catch (error) {
      card._images = []; event.target.value = '';
      label.textContent = error.message || 'Could not read product photo(s).';
      updateProductMapping();
    }
  });
  renumberProducts();
  updateProductMapping();
}

function renumberProducts() {
  [...$('productList').querySelectorAll('.product-card')].forEach((card, i) => { card.querySelector('.product-label').textContent = `PRODUCT ${i + 1}`; });
}

function updateUGCControls() {
  const isUgc = $('videoStyle').value === 'ugc';
  $('ugcOptions').hidden = !isUgc;
  $('productOptions').hidden = false;
  $('personImageArea').hidden = !isUgc || $('personSource').value !== 'upload';
  $('existingCreatorArea').hidden = !isUgc || $('personSource').value !== 'existing';
  $('customLanguageArea').hidden = !isUgc || $('spokenLanguage').value !== 'custom';
  updateProductMapping();
}

function resolvedSpokenLanguage() {
  const key = $('spokenLanguage').value;
  const labels = { english: 'English', filipino: 'Filipino/Tagalog', taglish: 'natural English-Filipino code-switching (Taglish)', spanish: 'Spanish' };
  const language = key === 'custom' ? $('customLanguage').value.trim() : labels[key];
  const accent = $('voiceAccent').value.trim();
  return accent ? `${language}; accent/delivery: ${accent}` : language;
}

function normalizeRuntimeInput() {
  const raw = Number($('duration').value) || 120;
  const normalized = Math.max(120, Math.min(1800, Math.ceil(raw / 30) * 30));
  $('duration').value = String(normalized);
  return normalized;
}

function updateStoryFormatControls() {
  const standalone = $('mode').value === 'standalone';
  if (standalone) {
    if (!$('duration').disabled && Number($('duration').value) >= 120) savedSeriesDuration = Number($('duration').value);
    $('duration').value = '30';
    $('duration').min = '30';
    $('duration').disabled = true;
    $('durationLabel').textContent = 'Runtime per standalone episode (seconds)';
    $('runtimeHelp').textContent = 'Standalone mode makes one 30-second video per independent episode.';
  } else {
    $('duration').disabled = false;
    $('duration').min = '120';
    $('duration').step = '30';
    if (Number($('duration').value) < 120) $('duration').value = String(savedSeriesDuration || 120);
    const duration = normalizeRuntimeInput();
    $('durationLabel').textContent = 'Minimum runtime per episode (seconds)';
    $('runtimeHelp').textContent = `${duration} seconds = ${Math.ceil(duration / 30)} clips of up to 30 seconds each.`;
  }
}

function notesWithoutConflictingRuntime(rawNotes, runtimeSeconds) {
  return String(rawNotes || '')
    .replace(/\b(\d+(?:\.\d+)?)\s*(seconds?|secs?|sec|s|minutes?|mins?|min)\b(?!\s+per\s+clip)/gi, (match, amount, unit) => {
      const seconds = /^(?:m|min|mins|minute|minutes)$/i.test(unit) ? Number(amount) * 60 : Number(amount);
      return seconds < runtimeSeconds ? '' : match;
    })
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s*;\s*;+/g, '; ')
    .replace(/^\s*[,;]\s*|[,;]\s*$/g, '')
    .trim();
}

async function preparePersonImage(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error('Please choose an image under 20 MB.');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / bitmap.width, 1600 / bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL('image/jpeg', 0.88);
}

async function runWorkflow() {
  if (running) return;
  const topic = $('topic').value.trim();
  const mode = $('mode').value;
  const videoStyle = $('videoStyle').value;
  const languageSpec = videoStyle === 'ugc' ? resolvedSpokenLanguage() : '';
  const personSource = $('personSource').value;
  const existingCreatorAsset = $('existingCreatorAsset').value.trim();
  const products = videoStyle === 'ugc' ? getProductEntries() : [];
  if (products.some(p => !p.name)) return setStatus('Every product entry needs a product name.', 'Error');
  const uploadedRefCount = products.reduce((sum, p) => sum + p.images.length, 0) + (videoStyle === 'ugc' && personSource === 'upload' && personImageData ? 1 : 0);
  if (uploadedRefCount > 12) return setStatus('Please attach no more than 12 total person/product reference photos per workflow.', 'Error');
  const requestedEpisodes = Math.max(1, Math.min(20, Number($('episodes').value) || 1));
  const episodeCount = products.length ? products.length : requestedEpisodes;
  const duration = mode === 'standalone' ? 30 : normalizeRuntimeInput();
  const clipCount = mode === 'standalone' ? 1 : Math.ceil(duration / 30);
  const finalClipSeconds = mode === 'standalone' ? 30 : duration - 30 * (clipCount - 1);
  const interval = (Number($('interval').value) || 45) * 1000;
  const rawNotes = $('extra').value.trim();
  const notes = notesWithoutConflictingRuntime(rawNotes, duration);
  if (notes !== rawNotes) $('extra').value = notes;
  if (!topic) return setStatus('Enter a story or series brief first.', 'Error');
  if (videoStyle === 'ugc' && $('spokenLanguage').value === 'custom' && !$('customLanguage').value.trim()) return setStatus('Enter a spoken language or choose a preset.', 'Error');
  if (videoStyle === 'ugc' && personSource === 'upload' && !personImageData) return setStatus('Choose a person reference image, or switch to another creator source.', 'Error');
  if (videoStyle === 'ugc' && personSource === 'existing' && !existingCreatorAsset) return setStatus('Enter the approved UGC creator name exactly as it appears in Higgsfield.', 'Error');
  chatBaseContext = `Topic: ${topic}; format: ${mode}; style: ${videoStyle}; language: ${languageSpec || 'not applicable'}; episodes/videos: ${episodeCount}; runtime each: ${duration}s; approved creator: ${existingCreatorAsset || 'see reference setup'}; products: ${products.map(p => p.name).join(', ') || 'none'}.`;
  chatSeriesContext = '';
  chatReferenceContext = '';
  chatTaskContext = 'No Higgsfield task has been submitted yet.';
  running = true; cancelled = false; capturedItems = []; activeStep = ''; renderItems();
  $('start').disabled = true; $('stop').disabled = false;
  try {
    const arenaTab = await getTab('arena');
    const chatTab = await getTab('chat');
    const [arenaInfo, chatInfo] = await Promise.all([
      sendTo(arenaTab, { type: 'PAGE_INFO' }), sendTo(chatTab, { type: 'PAGE_INFO' })
    ]);
    if (!arenaInfo?.composerFound || !chatInfo?.composerFound) throw new Error('A composer was not found. Sign in, open a normal chat, and reload both tabs.');
    const staleTabs = [['Arena.ai', arenaInfo], ['ChatGPT', chatInfo]].filter(([, info]) => info.build !== CONTENT_BUILD).map(([name]) => name);
    if (staleTabs.length) throw new Error(`${staleTabs.join(' and ')} tab still runs an older version of this extension, which is why the workflow could hang after the site finished. Reload that tab (or reload the extension), then start again.`);

    setStatus('Arena.ai is preparing a concise reference plan…', 'Running', 'Pre-production');
    const rawPackage = await submitAndWait(arenaTab, seriesPackageRequest(topic, episodeCount, duration, notes, mode, videoStyle, products, languageSpec), 300000, [], ['[[SERIES_PACKAGE_END]]']);
    const seriesPackage = extractSeriesPackage(rawPackage);
    if (seriesPackage.length < 120) throw new Error('Arena.ai’s reference plan was incomplete or could not be isolated. No Higgsfield references or videos were created. Let Arena finish its response, then retry.');
    addItem('CONCISE REFERENCE PLAN', seriesPackage);
    chatSeriesContext = seriesPackage;

    if (cancelled) return setStatus('Stopped before creating references.', 'Ready');
    setStatus('Higgsfield is creating reusable visual references. No videos are being generated yet…', 'Running', 'Reference pack');
    const imageForReference = videoStyle === 'ugc' && personSource === 'upload' ? [{ name: personImageName, dataUrl: personImageData }] : [];
    const productImageFiles = products.flatMap((product, i) => product.images.map((image, j) => ({ name: `product-${i + 1}-${j + 1}-${product.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.jpg`, dataUrl: image.dataUrl })));
    const referenceImages = [...imageForReference, ...productImageFiles];
    const initialReferenceReply = await submitChatAndWait(chatTab, referenceCreationRequest(seriesPackage, videoStyle, personSource, mode, products, episodeCount, existingCreatorAsset), 300000, referenceImages);
    const referenceResult = await waitForTask(chatTab, initialReferenceReply, 'reference', interval);
    if (referenceResult.status === 'STOPPED') return setStatus('Workflow stopped during reference creation. Existing tasks may continue in Higgsfield.', 'Ready');
    addItem('HIGGSFIELD REFERENCE ASSETS', referenceResult.reply);
    chatReferenceContext = referenceResult.reply.slice(0, 5000);

    let previousEpisodePlan = '';
    for (let episode = 1; episode <= episodeCount; episode++) {
      if (cancelled) break;
      setStatus(`Arena.ai is writing episode ${episode} as ${clipCount} sequential clips…`, 'Running', `Episode ${episode} of ${episodeCount}`);
      const product = products[episode - 1] || null;
      const clipCompletionMarkers = Array.from({ length: clipCount }, (_, i) => `[[CLIP_PROMPT_${i + 1}_END]]`);
      const rawPlan = await submitAndWait(arenaTab, episodePlanRequest(seriesPackage, episode, episodeCount, duration, clipCount, finalClipSeconds, notes, previousEpisodePlan, mode, videoStyle, product, languageSpec), 300000, [], clipCompletionMarkers);
      const clipPrompts = parseClipPrompts(rawPlan, clipCount);
      previousEpisodePlan = mode === 'series' ? clipPrompts.map((p, i) => `CLIP ${i + 1}: ${p}`).join('\n\n') : '';
      clipPrompts.forEach((p, i) => addItem(`EPISODE ${episode} · CLIP ${i + 1}/${clipCount}`, p));

      for (let clip = 1; clip <= clipCount; clip++) {
        if (cancelled) break;
        const actualSeconds = clip === clipCount ? finalClipSeconds : 30;
        setStatus(`Sending episode ${episode}, clip ${clip}/${clipCount} (${actualSeconds}s) to Higgsfield…`, 'Running', `Episode ${episode} of ${episodeCount}`);
        const styleInstruction = videoStyle === 'ugc'
          ? `UGC MODE: use the same saved canonical creator identity ID plus the outfit-specific Higgsfield reference ID mapped to this episode/product. Do not ask for or re-upload the original photo. Preserve face, body, hair, and identity; only the wardrobe reference varies between videos. Reuse this video’s outfit reference unchanged across all its clips. Spoken dialogue must be in ${languageSpec}; avoid automatic translation, code-switching, and subtitles unless explicitly requested. Use authentic smartphone/selfie framing, conversational creator delivery, and ordinary believable lighting/sound.`
          : 'CINEMATIC MODE: follow the established film-language and visual canon.';
        const referenceScope = mode === 'standalone'
          ? videoStyle === 'ugc'
            ? `This is independent standalone episode ${episode}; reuse the same UGC creator identity across standalone episodes, but use only this episode’s labeled story/location/prop references.`
            : `This is independent standalone episode ${episode}; use only references labeled for this episode and do not reuse another episode’s cast, location, or prop references.`
          : 'This is a continuous series; reuse the shared canon/reference IDs across episodes.';
        const productInstruction = product
          ? `This is the one-product video for ${product.name} (${product.brand || 'brand not specified'}). Use only its matching product reference and Arena-researched, source-grounded facts/benefits; do not show or mention another listed product.`
          : 'No advertised product is assigned to this video.';
        const generationRequest = `Use the connected Higgsfield MCP to generate ONLY episode ${episode}, clip ${clip} of ${clipCount}, duration ${actualSeconds} seconds. ${styleInstruction} ${referenceScope} ${productInstruction} Reuse the correct canonical references for every clip in this episode. Continue continuity from the previous clip’s ending frame if supported; do not create replacement references. Do not generate any other clip in this turn. Do not review or approve the result. After submitting, report the job ID and begin with GENERATION_STATUS: RUNNING, COMPLETE, FAILED, or UNKNOWN.\n\nSTORY CANON:\n${seriesPackage.slice(0, 5000)}\n\nTHIS CLIP’S ARENA PROMPT:\n${clipPrompts[clip - 1]}`;
        const initialReply = await submitChatAndWait(chatTab, generationRequest);
        const taskResult = await waitForTask(chatTab, initialReply, 'video', interval, episode, clip);
        if (taskResult.status === 'STOPPED') break;
        setStatus(`Episode ${episode}, clip ${clip}/${clipCount} render complete.`, 'Running', `Episode ${episode} of ${episodeCount}`);
      }
      if (cancelled) break;
    }
    if (cancelled) setStatus('Workflow stopped. Already-submitted Higgsfield tasks may continue; the next clip was not started.', 'Ready');
    else setStatus(mode === 'standalone' ? `All ${episodeCount} independent standalone episode(s) rendered at ${duration}+ seconds each. Episode stories are self-contained; no video review was requested.` : `All ${episodeCount} connected episode(s) rendered at ${duration}+ seconds each. References and story canon were reused; no video review was requested.`, 'Complete');
  } catch (error) {
    if (error?.name === 'AbortError' || cancelled) setStatus('Workflow stopped. Nothing further was submitted; tasks already sent to Higgsfield may continue on their own.', 'Ready');
    else setStatus(error.message || String(error), 'Error');
  } finally {
    running = false;
    activeStep = '';
    stopTicker();
    // Never leave the pill spinning: whatever happened, the panel is idle again.
    if (lastState === 'Running') setStatus($('statusText').textContent, 'Ready', '');
    else paintProgress('');
    $('start').disabled = false; $('stop').disabled = true;
  }
}

$('videoStyle').addEventListener('change', updateUGCControls);
$('mode').addEventListener('change', updateStoryFormatControls);
$('duration').addEventListener('change', () => { normalizeRuntimeInput(); updateStoryFormatControls(); });
$('duration').addEventListener('blur', () => { normalizeRuntimeInput(); updateStoryFormatControls(); });
$('spokenLanguage').addEventListener('change', updateUGCControls);
$('personSource').addEventListener('change', updateUGCControls);
$('addProduct').addEventListener('click', () => {
  if ($('videoStyle').value !== 'ugc') {
    $('videoStyle').value = 'ugc';
    updateUGCControls();
  }
  addProductCard();
});
$('personImage').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) { personImageData = ''; $('personPreview').hidden = true; return; }
  try {
    personImageData = await preparePersonImage(file);
    personImageName = 'ugc-person-reference.jpg';
    $('personPreview').src = personImageData;
    $('personPreview').hidden = false;
    setStatus('UGC identity image ready. Higgsfield will use it to create the reusable creator reference.', 'Ready');
  } catch (error) {
    personImageData = '';
    $('personImage').value = '';
    $('personPreview').hidden = true;
    setStatus(error.message || 'Could not read that image.', 'Error');
  }
});
updateUGCControls();
updateStoryFormatControls();
chrome.storage.local.get({ existingCreatorAsset: '' }, result => {
  if (result.existingCreatorAsset) $('existingCreatorAsset').value = result.existingCreatorAsset;
});
function persistCreatorReference() {
  const value = $('existingCreatorAsset').value.trim();
  if ($('rememberCreator').checked && value) chrome.storage.local.set({ existingCreatorAsset: value });
  else chrome.storage.local.remove('existingCreatorAsset');
}
$('existingCreatorAsset').addEventListener('input', persistCreatorReference);
$('rememberCreator').addEventListener('change', persistCreatorReference);

$('start').addEventListener('click', runWorkflow);
$('stop').addEventListener('click', async () => {
  if (!running) return;
  cancelled = true;
  $('stop').disabled = true;
  setStatus('Stopping… releasing the current wait. No further prompts will be sent.', 'Running', 'Stopping');
  if (activeTabId) await sendTo(activeTabId, { type: 'ABORT_WAIT' }).catch(() => {});
});
$('openArena').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'OPEN_OR_FOCUS', site: 'arena' });
  if (!r?.ok) setStatus(r?.error || 'Could not open Arena.ai.', 'Error');
  else setStatus('Arena.ai tab opened/focused. Sign in and select Chat → Search → Max.', 'Ready');
});
$('openChatGPT').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'OPEN_OR_FOCUS', site: 'chat' });
  if (!r?.ok) setStatus(r?.error || 'Could not open ChatGPT.', 'Error');
  else setStatus('ChatGPT tab opened/focused. Confirm Higgsfield MCP can create and reuse image references.', 'Ready');
});
$('copyAll').addEventListener('click', () => navigator.clipboard.writeText(capturedItems.map(item => `${item.label}\n${item.text}`).join('\n\n')).then(() => setStatus('All series materials copied.', running ? 'Running' : 'Ready')));
