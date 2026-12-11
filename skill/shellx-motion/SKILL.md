---
name: shellx-motion
description: Author, inspect, composite, track, stabilize, keyframe, preview, render, and connect local ShellX Motion packages through bounded CLI/debug contracts. Use for typed compositing graphs, bounded glTF/GLB import, Motion package edits, tracking, rich effects, local rendering, receipts, Design Studio handoff, or Cut linked-Motion workflows.
---

# ShellX Motion agent skill
Use this skill for local ShellX Motion package work and Motion-owned rendering called from Design Studio or Cut.

## Operating contract

1. Inspect before editing: validate the package, read `motion.state`, and query action discovery.
2. Use typed debug commands. Do not hand-edit package JSON when a command owns the operation.
3. Treat rich controls as allow-listed scalar properties, never as generic JSON paths.
4. Preview the affected timestamp after mutation and read the returned receipt.
5. Keep Design Studio as the precision authoring host and Cut as the editorial/link-lifecycle host.
6. Keep all execution local. Never infer permission for remote publish or hosted rendering.
7. Invoke as `shellx-motion <cmd>`, or `pnpm --filter @shellx-motion/cli run cli -- <cmd>` in a source
   checkout. No `motion` binary; dotted ids are MCP, not shell; a new package needs `write_local`,
   which outranks `edit_motion`. [All three](references/invocation-and-permissions.md).

## Cold-start recipe

When configured as MCP, Motion's bridge reads the owner-private per-start listener record, authenticates that listener before sending the per-start credential or request body, and never forwards the durable Workbench key; never put a token in agent config. If stopped, ask the host to start Motion with the required authoring roots and separate render package/input/output roots (or use the Workbench launcher and human Browse grants), then retry; request fields never create those authorities and remote publishing stays off.
See [Connect an agent](../../docs/public/connections.md) for desktop and headless setup.

```bash
# Installed form. In a source checkout: pnpm --filter @shellx-motion/cli run cli -- <cmd>
shellx-motion validate /path/to/package
shellx-motion actions find "change snow intensity"
shellx-motion actions guide motion.timeline.layer.rich.set
shellx-motion debug state --package /path/to/package
```

For an edit, write to an explicit output package and use the required trusted local tier:

```bash
shellx-motion debug layer-rich-set \
  --tier edit_motion --trusted-local-tier \
  --package /path/to/package --out /path/to/revision \
  --layer snowfall-stage --path environment.fall.intensity --value 0.81 \
  --created-by local-agent

shellx-motion debug preview-frame \
  --tier render_motion --trusted-local-tier \
  --package /path/to/revision --at-ms 2400 --out /path/to/previews
```

Use `--value-json` only for typed JSON syntax; rich controls still accept only declared scalar controls and construct-specific bounds.

## Path reveals

Use `pathReveal.start` and `pathReveal.end` on a visibly stroked, single-subpath `path` or
`freeform` shape. Each is a `[0,1]` scalar. `end <= start` draws no stroke. Browser accepts the
full validated contract. GPU admits one simple contour using the fixed command subset with
a butt cap and miter join. Native refuses `shape.path.reveal`. See [Path reveals](../../docs/public/path-reveals.md).

## Static particles and points trails

Use `effects.trail` on ordinary particles and ordered points. It accepts a static `durationMs`
of 1..2000 and 2..8 integer `samples`. The geometry has an 8,192-vertex budget and a
2,000,000-pixel stroke-work ceiling. Browser and Native draw it on CPU. The GPU scene lane
uses a fixed raster path. Compute v1 refuses the effect, and compute v2 has its own analytic
trail. See [Trails](../../docs/public/trails.md).

Run `motion.capabilities.match` on the package before choosing a lane. Verify GPU pixels and
adapter evidence on the target host.

## Surface facts that trap agents

Each of these is verified current behaviour, not a caveat. Read them before scripting.

1. **`--lane` means different things in `preview` and `render`.** `preview --lane` takes
   `native|browser|gpu`; `render --lane` takes `native|ffmpeg`, with frame rasterizer `--frame-lane browser|native|gpu`. Invalid cross-use fails with `unsupported_lane`; `render --lane
   native` writes one PNG still, not video. `motion.render.final` accepts `frameLane: "browser" | "native" | "gpu"`.
   GPU is strict with no fallback. V25-B1 accepts active-video **visual-only** preview only through a host-owned CFR provider: Core maps the request in integer microseconds; immutable-source/decoded-RGBA identities and stable dynamic-texture replacement are receipted; the completed LRU is capped at 32 entries / 128 MiB and in-flight RGBA at 64 MiB. No command argument configures it, and it proves neither audio nor final staging/encode/mux. Source coverage does not establish native pixels or cleanup on the current host. V25-B2 final video uses governed raw RGBA to FFmpeg directly or through durable segments; the segmented route accepts either a non-hybrid scene or exactly one strict data-only HTML/web/canvas or isolated restricted-GLSL texture whose frozen source/runtime/request/range-ledger/cleanup identities remain host-owned. Strict HTML aliases do not yet have native visual qualification. Native also refuses unsupported content; browser workflows require `browser`. For `linear-srgb-sdr@1`, read [the exact package recipe and refusal boundary](references/linear-srgb-sdr-final.md) and the generated [sample invocation](../../docs/public/RENDERING_SAMPLES.md).
2. **There is no `motion.screenshot`.** It was removed because Motion is a headless engine with no
   panel of its own: the command could only relay a request to a host and report `ok: true` for
   something it could not verify. Use `debug preview-frame` / `motion.preview.frame` for a real PNG
   plus receipt.
3. **`validate` is package-read-only, but it can retain evidence.** CLI writes a passed or failed
   `package.validate` receipt only with an explicit `--receipts-root` outside the package; Debug
   API/MCP and SDK use a governed `receiptsRoot` when their host has one. Without that destination,
   it returns identity, layer count, hosts, and lanes in the JSON envelope and creates no
   `receipts/` directory.
4. **CLI `render` returns the receipt inline and writes an output-sidecar copy.** Debug API/MCP
   `motion.render.final` returns it inline, but persists only under a caller/server-governed `receiptsRoot`; without that root it is envelope-only.
   `preview` and `capture-browser` write theirs beside the frame in `--out`; `template apply`,
   `template media-replace` write inside the output package. Batch receipts live under the
   batch workspace's `receipts/`. See [receipt destinations](../../docs/public/receipts-and-trust.md#where-receipts-live).
5. **Use `motion.job.*` for submitted work.** The CLI `render` and Debug `motion.render.final`
   calls block. The legacy `motion.render.status`, `.queue`, `.cancel`, and `.retry` commands
   operate on receipt evidence. See [Watching work you started](#watching-work-you-started).
6. **Depth compositions reject non-`normal` blend modes and all mattes.** Giving one layer `depth`
   makes it mandatory on every generated visual layer, requires a `camera`, bounds it to -0.9…3, and
   refuses any `blendMode` but `normal` (`depth planes do not yet support layer blend modes`). Build
   a lighten/screen glow as a `layer.gradient` under `normal`, or keep it out of the depth stack;
   `adjustment` layers are exempt and stay screen-space.
7. **Check the adaptive memory ceiling with `doctor`.** The governor aborts with
   `job_rss_limit_exceeded` when sampled process memory crosses the ceiling. The CLI writes a
   structured JSON failure envelope and exits non-zero. See [Rendering](../../docs/public/rendering.md#streamed-final-video)
   for streamed, segmented, and materialized delivery.
8. **MCP supports two protocol eras.** Modern `2026-07-28` clients call `server/discover` without initialize;
   legacy `2025-06-18` clients retain initialize/list/call. Trust the schemas in either mode; the server grant remains the ceiling.
9. **Discovery reports the Debug Server's cached update status.** The server's automatic checks and
   About share `updateAvailable`, `latestVersion`, and `checkedAt`. See the
   [update channel guide](../../docs/public/security-model.md#the-automatic-quiet-update-channel).

## Environment authoring

Create rain, water, snow, or fog as a bounded `type: "environment"` layer through
`debug layer-create --layer-json`. Then use `debug layer-rich-set` for declared parameters and
`debug keyframe-upsert` for animation. Use `debug keyframe-distribute` to evenly space three or more
keyframes in one receipt-backed edit. Seeds, quality, and timebase must remain explicit so preview
and final rendering converge.

For editable 2D position paths, use `debug spatial-position-upsert`, `-move`, and `-delete` rather
than issuing separate X/Y edits. One spatial edit owns the aligned `transform.x` and `transform.y`
point, one receipt, and one undo boundary. Temporal `easing` controls progress along a segment;
`linear`, `smooth`, `broken`, or `auto` spatial handles control its geometry and remain independent.

For reusable compositing branches, use `motion.compositing.graph.inspect`, `set`, and `remove` (CLI
aliases `compositing-graph-inspect`, `-set`, and `-remove`). The graph is versioned data, not code.
Allowed nodes are source, transform, mask, matte, blend, color, blur, and output; edges use typed
ports. Set validates identifiers, node fields, cycles, occupied inputs, disconnected branches,
matte constraints, depth, pixel work, and working memory before creating the output package. It
keeps the editable source layers as hidden round-trip data and records a deterministic fingerprint.
Inspect that fingerprint and compile metadata, then preview before handoff. Remove restores source
visibility and removes generated output. Never add expressions, callbacks, plugin names, URLs,
dynamic imports, commands, or package-selected binaries to a graph.

For deterministic property relationships, inspect first with `motion.procedural.inspect` or CLI
`procedural-inspect`. Relationships are typed scalar node graphs with stable layer/property refs;
they are not JavaScript or After Effects expressions. Author through `procedural-set`, toggle with
`procedural-enabled-set`, convert selected links to ordinary keyframes with `procedural-bake`, and
remove without baking through `procedural-detach`. Every mutation writes one copy-on-write package
and receipt, so Design Studio can map it to one undo entry. Bake only enabled relationships, inspect its
sample/keyframe/fingerprint evidence, then review the keyframe panel and preview. Never place code,
callbacks, globals, file/network access, plugin references, or dynamic property lookup in a node.

`kind` is `rain|water|snow|fog`, `quality` is `preview|balanced|cinematic` (there is no `"standard"`),
`mode` is `scene|overlay`, colours are `#RRGGBB`, and a document holds at most four environment layers.
Footage binding, effect masks, fog, and the closed sets are in [the environment reference](references/environments-depth-and-budget.md).
On the strict GPU lane, a fixed environment may retain bounded 2..8-sample `effects.motionBlur` through
retained accumulation and one composite. Temporal video, 3D, materials, hybrids, compute, and package shaders still refuse.
Do not add JavaScript, expressions, external shader URLs, commands, or network sources to a layer; restricted
shaders reference validated package-local assets, and fixed 3D scenes remain data-only.
## glTF and GLB scene import

Use `debug gltf-import` for a local `.gltf` or `.glb`; never embed a model by patching scene JSON. The importer preserves glTF 2.0 static triangles with embedded/GLB buffers. Its only textured route is the
**contained PNG base-color PBR direct-final subset**: exact `TEXCOORD_0`, an sRGB PNG base-color texture, opaque linear base-color/metallic/roughness/emissive factors, canonical immutable scene, and copied hash-bound bytes.
It is authenticated 1280x720 static GPU-to-FFmpeg direct final only (max 16 primitives/textures, 16 MiB decoded each, 48 MiB GPU, 4 MiB readback); generic browser/Native preview, segmented/resume, and editable-material claims refuse. JPEG, external URIs, samplers, extensions/compression, animation, skins, morph targets, sparse accessors, matrix transforms, and non-uniform scale refuse.
This is source, not hardware/installed-host proof; untextured packages retain their route. Read receipts; SDK `gltfImport` needs host-configured `authoringInputRoots` and `authoringOutputRoots`, never agent-supplied roots.
## Scene3D animation: persisted authoring and one strict preview lowerer

Persisted authoring remains closed Debug API/MCP copy-on-write work: use typed locators and exact integer `atUs`, write to an explicit absent/empty `outDir`, and read the receipt. Never hand-author the store. [The operating guide](references/scene3d-animation.md) gives the six-command workflow; the [generated Debug contract](../../docs/public/DEBUG_API_COMMANDS.md#motiontimelinescene3d-animationinspect) owns exact schemas. The direct `@shellx-motion/renderer-browser` `renderMotionGpuPreview` API lowers accepted persisted data through Core static/frame wrappers to one strict GPU PNG preview. Only visible root Scene3D layers are admitted; assets, companions/nesting, video, fonts, hybrid sources, effect modules, audio, final video, Native, FFmpeg, Cut, CLI, local SDK, generic Action/Debug preview, provider, and Unreal all fail closed before resource/session work. Source tests cover preflight, cancellation, staged-output freshness, receipt identity, and terminal cleanup. Verify PNG publication, pixels, and cleanup on the intended real WebGPU host before claiming native behavior.
## C2 layout-gap animation: persisted Core/Debug checkpoint, no renderer

Use only the closed `motion.timeline.layout-gap-animation.*` Debug lifecycle after a trusted static row/column `layout.apply`; exactly one application-bound track, exact application ID/fingerprint/ordered child IDs, integer `atUs`, canonical easing, and successor host authority are mandatory. Remove its final track before `layout.remove`; never hand-author `layoutGapAnimation` or alter static topology/transforms/timing. C2-L1 has no renderer route: Browser, Native, GPU, FFmpeg, Cut, CLI, SDK, Action, provider, and Unreal must pre-resource refuse. [The operating guide](references/layout-gap-animation.md) and [generated Debug contract](../../docs/public/DEBUG_API_COMMANDS.md#motiontimelinelayout-gap-animationinspect) own exact commands.

## Lottie and dotLottie import

`motion.lottie.import` ingests a Lottie JSON file; `motion.dotlottie.import` ingests a `.lottie`
container. CLI: `debug lottie-import` / `debug dotlottie-import` with `--source` and `--out`. Both
need `write_local` and host-approved input and output roots, exactly like
`motion.scene3d.gltf.import`.

- A `.lottie` container may declare several animations and several themes. `--animation` /
  `--theme` (`animationId` / `themeId`) select one; omit them to take the container's declared
  defaults.
- Every import writes a **lowering receipt** and an **adapter-diagnostics receipt** into the
  package it creates. Read them: they record what was flattened, what blend/gradient/theme rules
  applied, and what was explicitly unsupported. An import that succeeded is not the same as an
  import that represented everything.
- dotLottie state machines are **preserved, never executed**. Do not promise interactive
  behaviour from an imported container.
- Do not hand-author a Motion package and claim it is a Lottie lowering. The lowering rules exist
  only inside that library; reproducing them by hand produces an unattested package with no
  lossiness receipt.

## `transform.originX` / `originY` are PIXELS, not fractions

The rotation and scale pivot, measured in **pixels from the layer's top-left** — not 0..1.

```jsonc
// A 108x108 sprite that should spin about its own centre:
"transform": { "x": 500, "y": 300, "originX": 54, "originY": 54, "rotation": 90 }
```

Writing `originX: 0.5` sets the pivot half a pixel from the corner, so the layer rotates about its
top-left and **visibly slides away from where you placed it** — by roughly its own size at 180°.
The symptom is direction-dependent, which makes it easy to misread as a positioning bug.

Layers are positioned by **top-left**, so to centre a `w x h` layer on a point, set
`x = cx - w/2`, `y = cy - h/2`, `originX = w/2`, `originY = h/2`.

## Gradients: use `layer.gradient`, not stacked shapes

Browser faithfully renders gradients on the closed legacy primitives `rect` (including
`rectangle`), `rounded-rect`, `ellipse`, `triangle`, and `star`. Strict GPU admits gradients on
`rect`. Native refuses gradients. See [Shape geometry v1](../../docs/public/shape-geometry.md)
for open contours and legacy paths. Run `motion.capabilities.match` for the package.

```jsonc
{ "id": "glow", "type": "shape", "shape": "ellipse",
  "startMs": 0, "durationMs": 4000,
  "transform": { "x": 300, "y": 200, "width": 800, "height": 800 },
  "gradient": {
    "type": "radial", "centerX": 0.5, "centerY": 0.5,
    "stops": [ { "offset": 0,   "color": "#3f7fe0" },
               { "offset": 0.6, "color": "#16306a" },
               { "offset": 1,   "color": "#080b14" } ] } }
```

- `type` is `radial` or `linear`. Linear takes `angle` (degrees, clockwise from "to top");
  radial takes `centerX` / `centerY` in 0..1.
- 2–16 stops, each `offset` in 0..1.
- `gradient.angle` is keyframable, so a linear gradient can sweep.
- This is how you build a glow, a vignette, a soft light or a sky wash. A flat-filled ellipse at
  low opacity renders as a **grey disc**, not as light.

## Bounded HTML/CSS interchange

For ShellX/HyperFrames-style HTML interchange, use `html-snippet-import` or
`motion.html.snippet.import`; never render the input page as authority for editable content. The
bounded importer reads declared layer metadata and a small inline CSS subset without executing
scripts, handlers, stylesheets, or arbitrary transforms. Image/video `src` values must be supported
package-relative paths beside the source HTML. Imported assets are copied into the new package,
hashed in the receipt, bounded by per-file/total limits, and checked against traversal, symlink
escape, and executable/external SVG syntax. Read every discarded-feature finding before handoff.

HTML export likewise records Motion keyframes, effects, gradients, masks, media timing, and other
features it cannot preserve instead of presenting a flattened page as lossless interchange.

## Tracking and stabilization

Use `motion.analysis.tracking.request`, `inspect`, `apply`, `verify`, and `detach`; do not construct
tracking JSON or generated transform keyframes by hand. Request accepts only a manifest-declared
package-local video asset, runs FFprobe/FFmpeg in the contained `analysis` lane, and writes a copied
package with `analysis/tracking/<analysisId>.lifecycle.json`. Failed and cancelled retries preserve
`lastGood`; inspect source identity before applying it.

Point tracking uses translation. Planar tracking uses similarity or bounded homography; homography
stabilization is explicitly approximated as position, uniform scale, and rotation around the
reference bounds. Apply requires an explicit `segmentIndex` for partial results and keeps lost or
low-confidence gaps visible. Do not include low-confidence samples unless the user deliberately
chooses that tradeoff. Verify source bytes and generated keyframes before preview, render, or Cut
handoff. Detach restores the exact prior x/y/scale/rotation keyframes.

Design Studio owns visual point/bounds selection and later curve refinement. Cut receives linked rendered
media when stabilization uses scale, rotation, homography approximation, mixed easing, or any other
math Cut has not fixture-proven as receiver-exact. Read the exact CLI calls in
[references/cli.md](references/cli.md).

## Media-rich template authoring

Start from `motion.template.plan`, not a guessed package path — it returns the `authoringLoop` sequence, declared media slots, and quality targets for that family. Only 5 of the 12 pack families
declare `metadata.mediaSlots` / `story.beats`; plan the other seven from `motion.template.controls`.
No family ships a rendered MP4 as proof — render and read the receipt yourself, and never lower a
failed quality gate to make a render pass.

Full detail, including the five rich families and Cut's Generate-catalog exceptions: [references/media-rich-templates.md](references/media-rich-templates.md).

## Connector ownership

Before host handoff, inspect `runtime-probe`, `connector catalog`, then `connector describe <capability-id>`: all are read-only, project/provider/network-free. Source and ordinary packed installs are always `unmanaged`/distribution-`unverified`; never invent an id, clean-host qualification, or managed claim. The current v2 catalog admits P2A Template-to-Cut and P2B Canvas/Script/Source-to-Cut to the single persistent `motion.connector.submit` plus `motion.job.*` lifecycle; they remain Linux Browser-to-FFmpeg H.264 `rendered_media`. The host must supply a stable authenticated caller, caller-scoped opaque-reference authority, and immutable binding journal; never put a path or URL in the request. Legacy named routes remain compatibility-only and Scene3D/C6/C7 remain Cut-refused. Legacy Canvas/Cut filesystem routes also remain inside host authority: Canvas-to-MP4 and Cut Generate-to-Cut are Linux-only because their package publication requires exact descriptor-relative closed-tree proof; Canvas-to-MP4 needs configured authoring input/output roots, Template-to-Cut needs configured input and output roots, Canvas bridge needs an output root, and Cut Generate-to-Cut needs an output root plus an input root for `scriptPath`; request fields never create those grants. Consumers branch on protocol/request/lifecycle/output classes, never capability ids, so a new same-class Motion feature requires no Cut code change. Preserve an unknown future terminal error's bounded code, message, retryable flag, optional remedy/retryAfterMs and suggestedAction rather than translating it to a known code. Retry is explicit and may reopen only a retryable failed durable binding; never auto-resurrect interrupted or cancelled work.

- Design Studio authors and keyframes Motion controls through its path-free Motion session API.
- Design Studio presents procedural source/target labels, enable/disable, bake, and detach; it never asks
  users or agents to author JavaScript expressions.
- Motion validates, previews, renders, records receipts, and maps supported connector output.
- Cut-native editable lowering is receiver-exact: basic text/shapes may carry uniform opacity and
  `transform.x`/`transform.y` tracks. Motion normalizes positions through the Cut plan and routes
  mixed easing, transform scale/rotation, or other non-equivalent animation to rendered media.
- Cut edits, refreshes, relinks, rolls back, or detaches a linked Motion clip. It must not pretend
  to natively edit shaders, particles, 3D, environments, Motion blur, or non-equivalent film math.
- Unsupported native Cut constructs use an explicit rendered-media fallback with a reason. **Template-to-Cut P2A exception:** only Linux publishes its Browser-to-FFmpeg MP4 with typed values/placement; source is input evidence, never output—never pass `auto`, dry-run, Native, or GPU flags. **Canvas/Script/Source-to-Cut P2B exception:** Linux-only, absent-or-empty output, real Browser-to-FFmpeg H.264 `rendered_media` with an artifact handle and Cut plan; external inputs are evidence only. Never pass force, dry-run, editable/live/auto modes, native/GPU/frame-lane controls, alternate presets, audio, or injected renderer/FFmpeg/clock fields ([contract](../../docs/public/cut-and-design-studio.md#template-to-cut-and-p2b-canvas-script-and-source-to-cut)).

## Starting from nothing

Every other authoring command edits a package that already exists. To make one:
`shellx-motion package-create ./my-piece --name "My Piece" --duration-ms 5000`, or `motion.package.create`
over MCP — which needs **`write_local`, NOT `edit_motion`**: `write_local` is the higher grant
(`… < edit_motion < write_local < push_remote`), so `edit_motion` cannot create a package. Ask for it;
never hand-write one instead. Then `motion.package.validate` to check it **without rendering**.
The new package validates and renders as-is with one visible layer — an empty document renders a
blank frame you cannot tell from a failure. Creating into a non-empty directory is refused, not
merged. Do NOT start an original piece with the importers (glTF, Lottie, HTML snippet); those bring
in existing assets.

## Check the machine can render, before you author

One call answers it: `motion.platform.requirements` (CLI `doctor`). Read `satisfied` as "runs the
way you are about to invoke it" and `possible` as "runs at all"; when they differ, `alternative`
names the flag. Full response shape, statuses and the traps:
[references/platform-readiness.md](references/platform-readiness.md).

## Watching work you started

For asynchronous work, call `motion.job.submit` with `packageRoot` and `outputPath`. Final-video
delivery streams by default. Supply `segmented: { segmentFrames: 120 }` for durable segments.
Keep the returned `jobId` and the same authenticated owner for `motion.job.get`, `motion.job.list`,
and ordered replay with `motion.job.events`. Use `motion.job.cancel` to request cancellation and
wait for a terminal outcome. `motion.job.retry` creates a new linked job for an eligible failed run.
Reconcile `committed: true` before retrying. Failed records may omit `error`. Stop on cancellation
or when `pollAfterMs` disappears. See the [job lifecycle contract](../../docs/public/JOB_STATUS.md).

For blocking CLI `render`, choose a `--job-id` up front and match the stable `--caller-id` when polling:

```bash
shellx-motion render ./pkg --out out.mp4 --job-id my:render-1 --caller-id my-host:main
shellx-motion job get my:render-1 --caller-id my-host:main   # from another process
```

For blocking `motion.render.final`, pass `jobId` and poll through `motion.job.get` as the same owner.

## Source-of-truth references

- Read [rendering samples for agents](../../docs/public/RENDERING_SAMPLES.md) before choosing a sample or promising a rendering family; it distinguishes checked source/workflow evidence from pre-baked examples and reports release blockers.
- Read [references/cli.md](references/cli.md) for exact calls, layer examples, verification, and failure rules.
- Read [render output and frame ownership](references/output-ownership.md) before naming a render
  destination, passing a frame-directory option, retrying partial work, or retaining source PNGs.
- Read [agent-authored procedural scripts](references/agent-authored-scripts.md) before proposing
  package-local `web`, `html`, or `canvas` source. It is the route/permission/budget boundary for
  trusted local agent-authored scripts; it does not enable script import.
- Read [environments, depth cameras and the render budget](references/environments-depth-and-budget.md)
  before authoring an environment, a depth camera, or anything longer than a few seconds at 1080p:
  the closed value sets, camera-parallax arithmetic, and host memory policy.
- Read [implemented features](../../docs/public/FEATURES.md) before promising a capability or native host
  editability.
- Building or updating a HOST integration (Cut, Design Studio, anything driving Motion)? Read
  [host-integration.md](../../docs/public/host-integration.md) — it states what changed on Motion's
  side and what the host has to change on its own, and ends with a checklist. For the job/progress
  surface specifically, [cut-job-integration-spec.md](../../docs/public/cut-job-integration-spec.md)
  is the precise implementation spec.
- Read the [Debug API operator guide](../../docs/public/DEBUG_API.md) for server authentication,
  transports, discovery, and closed [checkpoint](references/checkpoint-storyboard.md),
  [relation](references/timeline-relations.md), and [relation-action](references/timeline-relation-actions.md) authoring.
- Treat `schemas/actions.json`, `schemas/debug.json`, `schemas/motion.schema.json`, and the host
  connector schemas as the machine contracts. If prose and a schema differ, stop and repair the
  drift before mutation or handoff.
