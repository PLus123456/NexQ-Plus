# NexQ Plus changelog

What changed in each NexQ Plus release. The update dialog reads this file;
`npm run release:plus` adds an entry. Upstream NexQ's own history is in
CHANGELOG.md.

## [2.41.7](https://github.com/PLus123456/NexQ-Plus/compare/plus-v2.41.6...plus-v2.41.7) (2027-01-01)

### Bug Fixes

* **overlay:** show the meeting window and captions over full-screen apps on macOS

## [2.41.6](https://github.com/PLus123456/NexQ-Plus/compare/plus-v2.41.5...plus-v2.41.6) (2026-11-29)

### Bug Fixes

* **sources:** keep an MCP secret that couldn't be read instead of overwriting it
* **meetings:** end without waiting when the overlay window is gone
* **config:** reread meeting audio settings after a failed write
* **quit:** say a quit is saving the meeting and ignore a double press
* **credentials:** read STT keys at meeting start despite a keychain cooldown
* **config:** finish legacy audio migrations across a recording toggle
* **config:** preserve exclusive engines and complete preset selections
* **markdown:** recognize TeX after numeric unit expressions
* **meetings:** finish recovery when the native overlay was destroyed
* **config:** merge concurrent meeting audio preferences atomically
* **quit:** finish interrupted audio switches and reset failed exits after meeting end
* **markdown:** preserve prices before formatted prose
* **stt:** drain cloud batches in order and tolerate slow requests
* **updater:** order completion events and immediate download retries
* **deepgram:** retry temporary rate limits during initial connection
* **quit:** recover meeting saves and handle repeated and macOS quit requests
* **credentials:** cool down failed macOS keychain reads
* **llm:** recognize provider completion without answer text
* **models:** recover backups from interrupted model publishing
* **translation:** allow explicit credential saves after a failed test
* **recording:** keep the meeting recording preference across windows
* **captions:** keep controls visible during a range drag
* **shortcuts:** reclaim stale bindings after a window reload
* **history:** keep speaker rename actions from blurring the input
* **markdown:** preserve TeX delimiters after numeric expressions
* **cli:** tighten writable session directories owned by the user
* **models:** skip harmless metadata when extracting model archives
* **models:** clean interrupted download directories on startup
* **updater:** time out stalled transfers while allowing slow downloads
* **history:** release meeting locks and preserve shared recordings
* **windows:** recover from a stale default microphone override
* **web-speech:** keep retrying transient recognition errors

## [2.41.5](https://github.com/PLus123456/NexQ-Plus/compare/plus-v2.41.4...plus-v2.41.5) (2026-11-29)

### Bug Fixes

* **ci:** preserve release script line endings on Windows
* address November 27 audit findings

## [2.41.4](https://github.com/PLus123456/NexQ-Plus/compare/plus-v2.41.3...plus-v2.41.4) (2026-11-23)

### Features

* **release:** NexQ Plus releases built on GitHub from a plus-v tag

### Bug Fixes

* **captions:** judge the mouse right on screens scaled unlike the main one
* **captions:** center subtitles and remove the outer frame when unhovered
* **captions:** the strip says where it is when it comes up empty
* **meeting:** a muted side no longer carries over, and in person uses the mic

## [2.41.3](https://github.com/PLus123456/NexQ-Plus/releases/tag/plus-v2.41.3) (2026-11-22)

The first NexQ Plus build, on upstream NexQ 2.41.3. Built locally; releases on GitHub start after it.

### Features

* **i18n:** Simplified Chinese interface throughout, with a live switch to English
* **llm:** several LLM connections with editable base URL, key, headers and hand-typed model IDs, and a model per task
* **stt:** Soniox live captions with one-way or two-way translation, regions picked by latency, and Whisper on another machine
* **captions:** a caption strip over the meeting, each line with its translation underneath
* **interview:** an answer window with question detection, predicted questions and bookmarks
* **rag:** a personal knowledge base with your own embedding and rerank endpoints and Chinese keyword search
* **audio:** echo cancellation, so the other side heard through the speakers is not transcribed as you
* **onboarding:** a six-step first-run setup that resumes where you left it
