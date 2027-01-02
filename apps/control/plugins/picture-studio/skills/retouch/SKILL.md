---
name: retouch
description: Retouch portraits, couples or group photos, including a fresh camera shot, while keeping each person recognizable.
---

For today's photos find the camera originals by folder and capture time in the owner's time zone. See the batches guide for dates and groups. Work from the original phone or attachment reference. Check where the light falls and which distractions matter. For exposure, white balance, noise or a crooked horizon, use only adjustments in edit_pictures. That keeps the original detail and avoids a redraw. Crop coordinates apply after straightening.

A model edit without a mask redraws the whole frame. It can change a face or lose detail, and a 12 or 50 MP photo may come back much smaller. Check the returned dimensions.

For a light retouch try `mask: {"faces":"all"}` or `mask: {"faces":[1,3]}` for the first and third faces from the left. Each selected face gets a separate render with surrounding context, blended into the original at full size. If detection misses someone, a rectangle works too. For a local change, give the mask or a tight region with room for its shadow. Describe the change in terms of the existing light. Ease the shadow under each eye while retaining the lower lid and skin texture. Keep fine lines, freckles, proportions, the shape of the smile, hairline and differences between the people. A stray hair against the sky calls for a smaller edit than a hairstyle change. Follow the owner's lead on stronger changes.

Use picture_settings with the job and open set to the picture numbers you want to inspect. Compare each person with the source, especially eyes, teeth and the line where faces meet. A low face score, an extra or missing face, or an unavailable comparison needs an honest note. A score alone cannot verify likeness. If it drifted, return to the original and narrow the change. Inspect the mask edge at full size for doubled contours or colour seams.

Show each result in chat. Save to the gallery only when asked. Otherwise explain that the edits are unsaved and offer all or selected copies. If asked up front, set save_to_gallery on edit_pictures. For a later request, use picture_settings with recent to find the job, then job and save_to_gallery with the chosen numbers or "all". For another adjustment use the chosen result's file reference, then save the new version if asked. Check the phone's receipts. On a call continue the conversation and tell the owner when the pictures are ready.
