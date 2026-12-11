# ShellX Motion changelog

Released entries describe published capabilities and bugfixes. An unreleased entry describes the
next source candidate until publication.

## 0.2.70 — 2026-12-11

- Bugfixes from the 0.2.69 security review and a whole-code audit; no new features.
- Rendering jobs: a render admission or render plan that is being written while another process
  replays it is no longer reported as invalid, and the connector job-binding journal has the same
  fix. The queue-wait limit now covers waiting for a machine-wide slot as well as the local one, and
  queue and work times are measured from when work really starts.
- Machine-wide job counting: a claim whose own run is removed by another process now reports "not
  admitted" instead of switching the process to local-only counting, and a job whose run disappears
  during its admission claim announces a new one within the same queue-wait limit. A repeated claim gives
  up its slot only when its own record reads cleanly and the slots are really over the limit; a
  briefly unreadable record no longer releases a running job.
- Windows: jobs submitted through the job coordinator (Debug API and MCP `motion.job.submit`) no
  longer fail with "job identity claim authority is unavailable". The claim store now proves its
  folders and files private through their Windows owner and access list instead of Unix permission
  bits, with the same link, size and no-overwrite checks as before.
- Job records stay in order when the system clock steps backward, so a finished job is no longer
  reported as unknown, and a paired output and receipt are no longer refused when the file-system
  clock steps backward while they are finalised.
- Windows: `SHELLX_MOTION_BROWSER` must be a drive path (`C:\...`) or a UNC share path. A path that
  Windows would resolve against the current drive, such as `/opt/google/chrome/chrome`, is now
  refused with a clear message.
- Receipts no longer offer cancel or retry for jobs that cannot be cancelled or retried.
- Image quality checks use one rule set in the CLI and the Debug API and decode each scored image
  once.
- The manual, the agent skill and the reference docs were corrected where they no longer matched
  Motion: the Workbench launch and the roots it needs, scripted packages, job and memory behaviour,
  GPU paths, CLI examples and receipt fields. `SECURITY.md` now gives the private reporting route.
- Source builds no longer keep output from deleted or renamed files, and the release checks fail
  when a test file named in CI is missing.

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
