# Brief 17 — project map

Committed on `graph2` as `83049e9` (`feat: turn the project graph into a living canvas map`). Nothing was pushed.

## What was built

Replaced the SVG with a device-pixel-ratio-aware 2D canvas, sized with ResizeObserver, occupying the full column at 70vh with a 420px minimum. The details card overlays the right side and moves below the canvas at narrow container widths. Full screen uses the native API with a CSS fallback.

The map has the requested light/dark kind palette, five shapes and kind letters, connection-based sizes, cached radial glows, curved colour-gradient connections and thicker strokes for multiple reasons between a pair. Task state has one new optional endpoint field: raw task state, or `waiting` for a nonterminal task needing the owner. Finished tasks stay solid, active tasks have a slow pulsing ring, waiting tasks have an amber dashed ring, and stuck tasks have a red dotted ring. The distinct patterns and DOM state text accompany colour.

Labels use a greedy screen-space occupancy grid, reserving item bounds, previously placed labels and overlay cards. Selection, hover, their neighbours and search matches take priority. Labels fade with zoom, use 11–14 CSS-pixel text, and shorten paths in the middle and titles at the end. A pointer card gives the full name, kind, state and connection count.

Implemented background pan with glide, pointer-anchored wheel/pinch zoom, keyboard zoom/pan/fit/clear, eased selection centring, drag-to-pin, double-click release/fit and Release all. The details card groups connections by reason, with selection and available Open links. Focus on this item provides a one-to-three-step local view and Show everything returns to the complete filtered map. Search highlights as you type and Enter chooses the best visible match. Coloured filter chips show counts. Sliders, idle preference, kind filters and pins persist per project in localStorage, with storage failures tolerated.

The accessible DOM list retains full names, item types, states, connection counts, selection buttons and available Open links. Selecting from the list preserves its keyboard focus. Canvas and controls have visible focus rings. No dependencies, build step or UI tests were added. app.js and other server files were untouched.

## Physics and motion constants

- Alpha decay: 0.0228, cooling toward zero, ending continuous layout ticks below 0.002. Drag target: 0.3. This gives a d3-style cooling curve rather than a fixed-duration jump.
- Velocity decay: 0.4 (retain 0.6 each tick), with movement capped at 12 world pixels per axis per tick. This damps oscillation while keeping neighbours responsive.
- Warm-up: 150 synchronous ticks before the first populated paint; alpha is about 0.0314 afterward. Opening then eases from 93% of the fitted zoom over 550ms. Reduced motion uses synchronous settling and instant view changes.
- Many-body strength: 115 × spread × alpha, divided by squared distance, with a minimum squared distance of 36. Repulsion considers at most 400 items per tick (rotating through larger maps), bounding pair work to 79,800 comparisons.
- Springs: rest length `(72 + 13 × sqrt(busier endpoint's connections)) × connection length`; strength 0.065 × alpha, distributed by endpoint degree. Busy items get breathing room. Spring work is capped at 2,400 per tick.
- Collision: two passes using a 64-world-pixel grid, radius plus 10px padding per item, 90% overlap correction per pass. Pins remain fixed; deliberately overlapping two pins can therefore override separation.
- Centre pull: 0.0025 × pull-to-centre × alpha. This keeps disconnected groups nearby without swallowing outliers.
- Item radius: `5 + 17 × sqrt(connections / maximum connections)`, spanning 5–22 world pixels.
- Pan glide retains 0.88 velocity per 16.67ms. Selection/fit easing is 420ms, wheel easing 180ms. Zoom spans 0.08–6, with fitted zoom capped at 2.
- Idle starts after four seconds without graph activity. Drift is at most three CSS pixels, reduced further at low zoom, with independent slow phases. Glows breathe softly. At most eight signals travel along the same quadratic curves as their connections; one starts at most every 1.1 seconds and lasts 6.5–11.5 seconds. Interaction removes signals immediately and eases drift/glows back over roughly 280ms.
- Settled ambient drawing and task progress pulses are capped at about 30 paints/second. Still scenes without progress tasks or idle animation have no ongoing animation frame. IntersectionObserver and document visibility stop frames and idle timers; reduced motion disables idle effects, progress pulses, glide and animated zoom. Observers, listeners, timers and frames are cleaned up on unmount.

## Verification

- `node --check src/ui/graph.js` passed.
- `node -e "import('./src/server/app.ts').then(()=>console.log('ok'))"` printed `ok`.
- The existing graph test was extended for done, running, owner-waiting and stuck task states. It failed on the absent field before implementation, then passed.
- `npm test`: final full run passed 79/79. The first run passed 78/79, failing `Telegram note prompts/replies, stale actions, private /new photos and done messages` at test/telegram.test.ts:121 because the prompt routing record was undefined. That test passed in isolation and the full rerun passed; no Telegram code was changed.
- `git diff --check` passed before committing.
- A one-off numerical evaluation of the actual simulation function with 300 items and 600 connections found zero overlapping discs and finite coordinates after 150 warm-up ticks. In a normal function scope in Node on this machine, warm-up took about 150ms and subsequent ticks averaged about 0.72ms. This measures physics only, not canvas rendering or browser frame rate.
- Pointer anchoring identities were checked numerically at DPR 1, 1.5, 2 and 3, and zoom 0.08, 0.5, 1 and 6. DPR is applied only in the backing-store transform; event positions and world/view transforms use CSS pixels. Pinch preserves the world point under the old midpoint at the new midpoint and zoom.

## What could not be checked by eye

No browser was available or used. I could not visually verify either theme's actual contrast and glow, curve crossings on real project data, label placement/fading and tooltip overlap, the calmness of drift/particles/progress pulses, the responsive card and native/CSS full-screen layouts, visible focus rendering, real mouse/trackpad/touch gestures, actual screen-reader announcements, or sustained browser frame rate and power use with 300 items and 600 connections. These need an in-browser review; the numeric checks do not establish those visual or runtime properties.

No real server was started, port 4317 was not used, the protected Foreman data directory was not read, and no credentials or other worktrees were accessed.
