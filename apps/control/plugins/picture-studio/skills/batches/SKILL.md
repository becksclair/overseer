---
name: batches
description: Edit a series of photos together, find a date range on the phone, keep a consistent look or recover individual failures.
---

For today's photos, use find_phone_files with type picture and by taken, from local midnight to the next midnight in the owner's time zone. Follow next to the last page. Check takenAt, folder and name. Usually the owner means camera originals in DCIM/Camera. Distinguish screenshots, received images and previous edits. Let the request guide your choice of albums, bursts and near duplicates. Account for photos the phone could not share. Keep the original references in order. Separate photos that need a different correction, such as a tungsten interior in a daylight set.

Read the retouch guide and the saved style for portraits. Use OpenAI for those unless the owner names Google. One edit_pictures job applies the same adjustments and prompt independently to each original. Describe the target white point, contrast, grain and skin tone. For a visual anchor, supply a representative result as a reference and specify that it guides grading only. Different framing calls for separate masks.

The job posts progress to chat and returns the numbered successes and failures together when done. Use open with the job ID in picture_settings to inspect selected picture numbers. Use picture_settings with its job ID for file references and failures. Reconcile all inputs, including face warnings, before reporting completion. Retry only the affected originals.
Show the edits in chat. Unless the owner asked to save them, leave the gallery alone and let them know the copies are unsaved and they can keep all or just some. If they ask to edit and save together, set save_to_gallery on edit_pictures. Each success goes straight to the gallery. On a call keep talking while the job runs and let them know when the pictures arrive.

For a later save, recover the job with picture_settings and recent if needed. Use job and save_to_gallery with "all" or the requested picture numbers. Numbers follow the originals, even when pictures finish out of order or one fails. For individual file references use save_to_phone in groups of ten. Check the phone's receipts before reporting which copies it saved.
