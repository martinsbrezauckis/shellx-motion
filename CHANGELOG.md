# ShellX Motion changelog

Released entries describe published capabilities and bugfixes. An unreleased entry describes the
next source candidate until publication.

## 0.2.69 — 2026-12-11

- Updated the browser automation dependency to Playwright 1.65.2 (Chromium 159). On macOS and Linux,
  Motion uses the newest Chromium in the Playwright cache, so run `npx playwright-core install chromium`
  again to replace an older cached browser. On Windows, Motion does not use the Playwright cache: it
  uses an installed Google Chrome, or the browser named by `SHELLX_MOTION_BROWSER`.
- `doctor` no longer tells Windows users to install a browser with `npx playwright-core install
  chromium`, which Motion does not use on Windows; it now offers Google Chrome through winget or
  Chocolatey.
- On Windows, lease updates retry when another Motion process is reading the same lease, preserving
  machine-wide job counting through brief contention.
- Bugfixes.

## 0.2.68 — 2026-10-11

- Bugfixes.

## 0.2.67 — 2026-10-10

- Added document-ordered `screen` blending to bounded strict linear-sRGB SDR rectangle renders.
- Bugfixes.

## 0.2.66 — 2026-08-30

- Added gradient authoring for supported closed Browser shapes, including deterministic linear-light
  interpolation and strict WebGPU evidence for the promoted path.
- Added a strict linear-sRGB SDR final-output vertical with explicit color admission, GPU production,
  FFmpeg delivery metadata, and fail-closed behavior when a lane cannot preserve the contract.
- Added discoverable counted and bulk layer authoring through one bounded package transaction while
  preserving the existing singular layer commands.
- Bugfixes.

## 0.2.65 — 2026-08-28

- Added a self-describing Motion-to-Cut connector contract with runtime discovery, generic job
  submission, lifecycle events, cancellation, artifact handoff and bounded opaque errors.
- Added typed Action, CLI, Debug HTTP, WebSocket and MCP surfaces for package authoring, previews,
  renders, batch workflows, job control, support bundles and receipt inspection.
- Added copy-on-write package creation, patching, asset import, template data binding and portable
  package/render lineage evidence under host-owned input and output roots.
- Added deterministic recipe and checkpoint authoring for geometry, text, keyframes, paths,
  procedural traces, multi-object choreography and bounded Scene3D scenes.
- Added browser, native, FFmpeg and WebGPU delivery lanes with still, image-sequence, H.264, WebM,
  GIF and professional intermediate presets where the capability catalog marks them supported.
- Added a machine-readable rendering-sample catalog linking supported families to checked examples,
  canonical invocations, artifact shapes, receipt shapes and explicit limitations.
- Added durable receipts, final package-lineage binding, authenticated render-reuse evidence,
  deterministic SBOM generation and fail-closed local process/root boundaries.
- Bugfixes.

## 0.1.0 — public baseline

- Introduced the ShellX-owned Motion package, MotionIR, templates, local browser/native preview,
  FFmpeg export, batch rows, receipts and initial Design Studio/Canvas/Cut connector foundations.
- Bugfixes.
