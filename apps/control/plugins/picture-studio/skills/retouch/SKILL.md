---
name: retouch
description: Retouch portraits, couples or groups, choose different edits per person, or remember a retouching preference.
---

Read settings.retouchStyle from picture_settings first. Combine it with the current request. A lighter or stronger touch applies to this job. For a lasting change, update defaults.retouchStyle with the revised preference, keeping the parts that still apply.

Use provider openai for portrait retouching even when the saved editing default is Google. If the owner chooses Google, use it and compare the result carefully. Say plainly if there is little visible change. Other edits and new pictures follow their saved defaults.

For today's photos find camera originals by folder and capture time in the owner's time zone. See the batches guide for dates and groups. Start with the original reference. Use local adjustments for exposure, white balance, noise, straightening and crop. An unmasked redraw can change faces and lose resolution.

Aim for a visible, believable portrait retouch. Tame flyaways and frizz, define the hair and bring out its shine while retaining colour, length and style. Soften wrinkles and fine lines noticeably, clear temporary blemishes and redness, even the skin and lift shadows under the eyes. Take a little shine off the forehead, nose, cheeks and chin, as if lightly powdered. Leave a soft natural glow and real skin texture. Keep identifying marks, makeup, expression and pose intact. Preserve the metal and colour of each piece of jewellery.

If the light already flatters the people in the photo or the owner wants natural light, keep it. Otherwise give everyone the same studio lighting, matched to the background. Place a large soft key just above the camera on the side the light already comes from. Let it shape the cheeks and jaw gently and leave clear catchlights in the eyes. Add soft fill from below and a warm rim of light along the hair. Keep colours natural and avoid haze.

A close phone camera can exaggerate the nose and centre of the face. When correcting perspective for the owner, describe the view from about two metres away with a portrait lens. Keep the person recognisable. Apply the hair and skin treatment to other people too, keeping their facial geometry unless asked to change it.

For different treatment per person, use picture_settings with identify_owner and the photo reference. The shared camera profile can give a face number from the left. If uncertain, inspect the picture and context or ask once. Edit one person at a time with `mask: {"faces":[1]}` for the first, passing the resulting file to the next edit. For the same treatment use `mask: {"faces":"all"}`. Each face gets a separate crop and a full-size local blend. Include the hair in a custom region if needed.

Use picture_settings with job and open to compare each person with the source, particularly eyes, teeth and the join between people. Check the dimensions and any likeness notes. An intentional change can lower the score. For an unwanted change start again from the original with a narrower request.

Show each result in chat. Save to the gallery only when asked. Otherwise explain that the edits are unsaved and offer all or selected copies. If asked up front, set save_to_gallery on the final edit. For a later request, find the job with picture_settings and recent, then pass job and save_to_gallery with the chosen numbers or "all". Check the phone's receipts. On a call continue the conversation and tell the owner when the pictures are ready.
