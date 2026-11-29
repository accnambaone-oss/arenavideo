# Arena Micro-Movie Workflow — Chrome extension prototype

Manifest V3 Chrome extension for a browser-driven Arena.ai → ChatGPT → Higgsfield MCP workflow. No Arena.ai API key is required; the extension automates the signed-in website tabs.

## Story format and style
- **Standalone episodes:** choose any episode count. Each independent episode is exactly one 30-second Higgsfield render with a self-contained story; there is no shared plot or assumed story continuity. Non-UGC cast, locations, costumes and props are labeled per episode. In UGC mode, the selected creator identity is intentionally reused while each episode remains a separate story.
- **Continuous episodic series:** selected episode count shares an ongoing story bible, characters, visual references, and continuity. Each episode is at least 120 seconds by default and is generated as multiple clips of up to 30 seconds.
- **Cinematic micro-movie** or **UGC creator videos:** UGC uses an authentic creator/selfie-phone-video style and one creator identity consistently across clips and episodes. UGC spoken language defaults to English; Filipino/Tagalog, Taglish, Spanish, and custom language/accent are available. The language instruction is passed to Arena scripts and every Higgsfield clip request.

## UGC person and product ads
- Choose **Create a consistent creator with Higgsfield**, **Use my attached reference image**, or **Reuse an existing Higgsfield workspace creator**. For an existing creator, enter its approved workspace name exactly as Higgsfield shows it. The extension can remember that name locally; ChatGPT asks the MCP to locate and reuse that named creator without re-uploading the source photo. For a new uploaded person, the image is attached once to create a canonical asset ID. Higgsfield is then asked to derive one outfit-specific reference per video from that saved creator asset—changing clothing only. Face/body/hair/identity stay fixed, and each outfit reference is reused across that video's clips. Use only an image you own or have permission to use.
- The product panel is visible on the side panel; clicking **+ Add product** automatically switches video style to UGC. Add multiple products with a name, brand, official product URL, and up to three reference photos each. One listed product maps to one video; the product count controls the number of videos. The prototype supports up to 20 product entries and 12 total person/product photos in a workflow.
- Arena Search → Max is instructed to research each product separately, prefer official/reputable sources, distinguish verified features from inferred benefits, cite source URLs, and avoid unsupported claims. Higgsfield is asked to reuse the matching product reference and preserve its real appearance. Generated packaging text/logos may still distort; use a real product image overlay in editing if exact branding is critical.

Standalone mode is one 30-second render per episode. Continuous-series episodes are split into clips of at most 30 seconds: a 120-second episode uses four clips, and longer runtimes are rounded up to a whole number of clips, shortening the last clip as needed. The 120-second minimum and correction of conflicting duration notes apply only to continuous-series mode.

## Install/update
1. Extract `arena-video-extension.zip`.
2. Open `chrome://extensions` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the extracted `arena-video-extension` folder. For an update, replace the folder contents and click the extension's **Reload** button.
4. Reload the Arena.ai and ChatGPT tabs so their content scripts are refreshed. The panel checks this automatically: if a tab is still running an older copy of the page script, it says so instead of waiting on it.
5. Sign in to both sites. In Arena, select **Chat → Search → Max**. Confirm the Higgsfield MCP can create reusable image references and use those references in video generation.
6. Open the extension side panel, choose story format/style, enter the brief/runtime, optionally add UGC products and photos, then click **Build references & start**. Keep the panel open.

## Workflow
1. Arena.ai returns a concise reference brief (story concept, only essential continuity facts, and short ready-to-use reference prompts); product ads also include concise verified facts and source URLs.
2. ChatGPT uses the Higgsfield MCP to create reusable references for the creator, locations, and products. In UGC upload mode, the selected person and product photos are attached to this request.
3. Arena.ai writes only the episode clip prompts, tagged in `[[CLIP_PROMPT_N_BEGIN]] ... [[CLIP_PROMPT_N_END]]` blocks. The extension waits for every expected closing marker and a stable response before proceeding.
4. ChatGPT sends one clip at a time to Higgsfield, reusing the correct episode/product references and carrying within-episode continuity from the previous clip where supported.
5. The extension asks ChatGPT to check each reference/video job periodically. It advances only on an explicit completion status. It does not ask for video review or approval.
6. If ChatGPT reports a full context window, the extension opens a fresh chat and carries over the series canon, Higgsfield reference asset map, and latest job ID/status. It asks the current task to continue without re-submitting an already active generation.

## Important limitations
- This is browser UI automation, not an official Arena or ChatGPT API integration. Site DOM changes can break composer detection, sending, context-full detection, fresh-chat navigation, image attachment or response extraction.
- Image attachment depends on ChatGPT's current upload input being detectable and on the Higgsfield MCP being able to use attached images as reference sources. If not, attach the images manually in ChatGPT before retrying.
- The Arena response must include the requested marker blocks; otherwise the extension pauses rather than risk sending unsegmented text to Higgsfield.
- The connected Higgsfield MCP must actually create reusable reference assets and accept them in later video jobs. The extension cannot directly inspect MCP internals; ChatGPT's status reply is its signal.
- The extension waits for each ChatGPT turn to finish before it sends a status-check prompt. If the MCP call blocks the turn until rendering finishes, it waits for that turn to return.
- Arena's completion signal is its closing marker (`[[SERIES_PACKAGE_END]]`, `[[CLIP_PROMPT_N_END]]`) plus a reply that has stopped changing. Arena can leave a stale **Stop**/spinner control on screen after it has finished, so a visible Stop button on Arena is not treated as "still generating"; ChatGPT's Stop button is. If a reply never resolves, the panel reports a timeout instead of staying on Running.
- The workflow is sequential and the side panel must remain open. Stop releases the current wait and the status-check countdown immediately, and prevents future steps, but it cannot cancel a job already submitted to Higgsfield.
- The extension sends your topic, uploaded person/product references and prompts to the websites you use; nothing is sent to a separate server.
