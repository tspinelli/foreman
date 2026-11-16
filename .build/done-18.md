# Brief 18 — the project graph in 3D

Committed on `graph3` as `27ef6f6` (`feat: turn the project map into a rotating 3D canvas`). Nothing was pushed. This report was written after the requested source commit; `.build/done-18.md` is ignored by the existing repository rules and remains on disk.

## What changed

The map now starts in 3D. Items begin on a golden-angle sphere-like spiral and the existing repulsion, springs, centering and two collision passes act on all three coordinates. The renderer stays on the hi-DPI 2D canvas, without libraries or WebGL.

A remembered per-project 3D / Flat control switches between perspective turning and the front-facing 2D map. Flat forces every live z coordinate to zero, retains background pan and the existing shapes, colours, glow, signals, labels and task states. Switching into Flat parks existing spatial depths so returning to 3D restores them. Pins persist as [x, y, z]; legacy [x, y] pins load with z = 0. Dragging a pin in Flat puts its stored depth at zero.

Background drag turns the map. Shift-drag, right-button drag and a two-finger touch drag pan; spreading fingers zooms around their moving midpoint. Wheel zoom remains pointer-anchored; Shift+wheel also pans. Arrows turn in 3D, Shift+arrows pan, and Flat retains ordinary arrow panning. The existing + / −, 0 and Esc shortcuts remain. Double-clicking empty space fits and faces front; Fit and 0 fit at the current rotation. Item drags invert the rotation and perspective at the grabbed item's camera depth, preserve the grab offset, freeze the lens for the gesture and pin all three world coordinates on drop. Double-click releases a pin, including when the first click has begun centring it.

Selection keeps neighbours bright and the details card, and eases the item to the near side and screen centre with the shortest horizontal turn. The vertical limit still applies to items close to the poles; screen pan centres those items. Search, filter chips/counts, local focus at depth 1–3, the DOM list, Release all, Arrange again, layout sliders, full screen, optional storage, theme observation and lifecycle cleanup remain in place. Untouched maps still re-fit after settling, including when settling finishes during an existing camera transition.

Each frame reuses item projections and connection curve records and performs one combined back-to-front depth sort. Connections use midpoint depth for ordering, thickness, fog and opacity. Items use perspective size with the existing minimums, background-mixed colour fog and stronger near-side glow. Hit testing uses the projected positions and gives the nearest item priority. Labels stay upright in CSS pixels; priority items come first, then near labels. Placement refreshes at 4 Hz and tries the previous side before alternatives, while the labels follow their items between placement passes. Far labels fade sooner. Theme palettes are precomputed; search text, shortened labels, progress state, adjacency highlighting and letter fonts are cached.

Idle starts after four untouched seconds. In 3D it adds a slow horizontal turn and a small vertical nod to the existing breathing glow, drift and travelling lights. Interaction stops automatic turning immediately, and idle resumes from the current orientation. Disabling idle animation or enabling reduced motion stops automatic turning. Hidden and off-screen maps pause, and the existing timeout draw fallback remains. The fallback timer is now cleared on unmount too.

Only src/ui/graph.js and the graph block of src/ui/styles.css changed as product source. No app.js, server, dependency or UI-test changes.

## Camera and constants

- Rotate around Y first: x1 = cos(yaw)·x + sin(yaw)·z; z1 = −sin(yaw)·x + cos(yaw)·z. Then rotate around X: y2 = cos(pitch)·y − sin(pitch)·z1; z2 = sin(pitch)·y + cos(pitch)·z1. Positive camera z points away from the viewer; the near side is negative.
- Perspective is scale = focal / (focal + z2), then screen = screen centre/pan + rotated x/y × scale × zoom. Zoom k is the camera's distance/scale control. CSS pixels are used throughout the camera and gestures; DPR affects only the backing store.
- Focal is max(900, 2 × scene radius + 100), where scene radius includes item padding. Therefore the entire shown map stays safely ahead of the eye plane at any angle, including widely spread saved pins. Flat uses scale 1.
- Unprojection first divides out zoom and perspective at a fixed camera depth, then reverses X and Y rotation. Wheel anchoring scales the screen displacement about the pointer; this preserves its ray at every depth. Pinch uses the same identity between the old and new finger midpoint.
- Turn sensitivity: .006 radians per CSS pixel. Vertical rotation: ±80°. Release spin is capped at .08 radians per nominal frame and retains .92 per 16.67ms. Pan retains the original .88 glide decay. Reduced motion removes inertia and transitions.
- Idle turn: 2π / 90,000 radians per millisecond. Nod: .055 radians (about 3.2°), with a roughly 69-second period, applied incrementally to preserve the existing orientation. Ambient paints retain the approximately 30fps cap.
- Camera easing: existing 420ms for fit and Flat selection, 180ms for wheel, 550ms opening; 600ms for 3D selection. Shortest rotation uses atan2(sin(delta), cos(delta)).
- Fit measures projected bounds at the requested orientation and reserves the existing card/local-view margins plus 32 CSS pixels for minimum-size bodies. Zoom-in remains capped at 6 and fitted zoom at 2. The zoom-out floor is lowered from .08 to .00001 so accepted distant saved pins can still fit.
- Physics constants are unchanged from the actual file supplied for this brief: repulsion 80 × Spread × alpha / max(36, squared 3D distance); spring rest (58 + 11√maximum endpoint degree) × Connection length; spring strength .065; centre pull .009; alpha decay .0228; retained velocity .6; movement capped at 12 per axis per tick; collision padding 10 per item with .9 correction over two passes; radius 5 + 17√relative degree. The prior done-17 report lists older, different tuning values; the source is authoritative here. No repulsion/rest-length retuning was chosen without visual evidence.
- Repulsion still samples at most 400 items and springs at most 2,400 connections. For the requested few-hundred-item case, collision uses allocation-free pair checks with early axis rejection and full 3D separation. Warm-up remains 150 ticks. The quadratic collision work is intended for this map size, rather than an unbounded graph.
- Depth light factor: clamp(.82 − .65 × z2/focal, .35, 1). A 32-step palette blends toward the sheet colour, and label opacity uses the square of the light factor.

## Verification

- `node --check src/ui/graph.js`: passed.
- `node -e "import('./src/server/app.ts').then(()=>console.log('ok'))"`: printed `ok`.
- `npm test`: 83/83 passed, zero failures. No UI tests were added or run.
- `git diff --check`: passed.
- A temporary numerical harness evaluated the actual rotation, inverse, simulation and fit functions from the source. It checked 600 combinations of angle, zoom (.00001–6) and DPR (1, 1.5, 2, 3): length preservation, project/unproject round trips, dragging in a constant camera-depth plane, pointer-anchored zoom at three depths and moving-midpoint pinch anchoring. All passed. It also checked shortest-way selection, the near-side sign, pole handling, 15 rotated fits in each mode and safe fitting of pins near the accepted million-unit limit.
- A synthetic 300-item, 600-connection fixture produced finite coordinates, preserved its pin and had no overlapping item bodies after 150 ticks. The 3D depth span was approximately 811 world pixels; Flat stayed at z = 0. Representative Node timings were about 130ms for 3D warm-up and .71ms per subsequent physics tick (.77ms in Flat). These are physics measurements, not canvas or browser frame-rate measurements. The temporary harness lives outside the repository and is not a UI test.

## What could not be verified by eye

No browser was available or used. Perspective strength and legibility on actual project shapes, fog/contrast/glow in both themes, crossings and occlusion while turning, label crowding and stability, the feel of turn inertia and nodding, selection transition calmness, actual mouse/trackpad/touch double-click/pan/pinch gestures, tooltip/card placement, responsive and full-screen layout, visible focus, screen-reader announcements, and sustained browser frame rate/power use at 300 items/600 connections still need an in-browser review. Numerical checks establish the camera identities and sampled physics, not those visual or device-runtime properties.

The real server was not started, port 4317 was not used, the protected Foreman data directory was not read, and no credentials were read or printed. No other worktree was modified and nothing was pushed.
