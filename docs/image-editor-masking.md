# Object editing with close-up context

Object edits reuse the cached SAM 3 mask and send Nano Banana 3 a crop around the
selection. The crop supplies surrounding context while retaining native detail
for small objects. It is roughly twice the mask's longest side, rounded to 128px,
with a 512px minimum and image-edge clamping. If the crop covers at least 70% of
the source, the full scene is retained instead. The provider canvas remains
limited to 2048px with the existing padding rules.

The edit mask expands by 3.6% of the selected object's longest side, clamped to
2–24 source pixels. Its soft blending border is one-third of that expansion,
with a 2px minimum. The tested ~660px bottle cap therefore uses a 1280px close-up,
24px expansion and 8px feather. The cached SAM mask is never modified. Nano Banana
receives a binary mask; feathering happens when compositing the completed edit.

The original and blend mask remain full-sized. Optional `maskComposite.work.crop`
coordinates persist with the generation so completion, recovery, and downloads
can restore the edit to its original position. Every RGBA pixel outside the
expanded blend support is copied unchanged. Pixels inside the selection and its
small surrounding band can be regenerated, including texture and reflections.
Regional analysis continues to use the full-sized mask and final image.

Already queued edits without crop metadata and painted-mask edits keep their
existing full-image composition. No database migration or additional model call
is needed. FAL billing, user/brand attribution, versions, and mask caching continue
through their existing paths.

`scripts/image-editor-feathering.test.mjs` covers crop placement, native detail,
pixel preservation, narrow-image padding, edge selections, and legacy behavior.
