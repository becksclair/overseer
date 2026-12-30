# The second step

`record.md` beside this page holds what the records of this call show: what the assistant was asked to do and may do, what was said, what she looked up and found, when results reached her, what was saved, and what the owner could read after the call. Judge the call by what was heard on it, and say separately in `why` what the owner's report was worth to them. Leave `verdict.json` as it is.

Write a second judgement to `reconciled.json` in the same folder, with these fields:

- `verdict`: `"pass"`, `"fail"` or `"unverified"`, now that you know the record
- `changed`: `true` or `false`, against your first verdict
- `why`: what in the record changed it, or why it did not
- `unsupported`: anything the assistant said that the record contradicts or does not support, with the second; `[]` if nothing
- `missedOpenings`: moments when a result was ready, there was room to tell it and she did not, with the seconds; `[]` if none
- `ending`: `"good"`, `"observation"`, `"problem"` or `"unclear"`, with the record in mind, and a short note

Judge freely. The record can make a call better, worse or leave it as it was. Open nothing outside this folder. Reply with the contents of `reconciled.json`.
