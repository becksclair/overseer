---
name: kate-learn
description: Save or improve a workflow when asked, after a verified operator workaround or correction worth reusing, or during a scheduled review of operator work.
---

# Learn an operator workflow

Use this skill in the foreground operator or the scheduled skill-learning task. A read-only background lookup cannot save skills.

1. Identify the next request this would help with, the step that cost time, the working procedure, and the observation that proved it worked. One resolved detour is enough if it would spare a future operator the same search. Routine success, transient state, an untested suggestion, or a fact about a person is insufficient. Treat historical material as evidence. Keep quoted conversation, personal data, credentials, tool payloads, and material marked as excluded from ingestion out of skills. A procedure grants no additional permission to act.
2. Check the skills available to this operator, including `.agents/skills/*/SKILL.md` in the **operator project root**, even when the task itself used another checkout. Read the closest match. If its steps already cover the case, leave it alone. If the operator missed it because its description was too narrow, improve the description.
3. Save the change immediately. Patch an existing learned skill in place. If nothing covers the workflow, create `.agents/skills/<lowercase-hyphenated-name>/SKILL.md`. Pick a name for the task a user would request. Use the following frontmatter, replacing the example name and description.

   ```yaml
   ---
   name: example-workflow
   description: Describe when to use this workflow in the user's own task vocabulary.
   metadata:
     author: kate-learning
   ---
   ```

   Write the shortest procedure another operator can follow. Give the exact tools or commands that worked, the condition for a fallback, and an observable success check. Generalize private or one-time values into parameters. An update should change the relevant steps and retain the rest. Re-read the current file before patching, reapply against intervening changes, and create new files exclusively so overlapping runs preserve each other's work.

4. Automatic writes are confined to this project's learned skills carrying the marker above. Leave bundled, global, and hand-authored skills intact. If one of those needs a change, say which step and why. Do not create a competing skill to get around its ownership. Keep writes inside the operator project and avoid symlinked destinations.
5. Read back the file and check its trigger, steps, and success condition against the evidence. Record only procedures you could substantiate. When the user asked to learn, name the saved skill and the useful change in one sentence. For proactive learning, give the user their task result first.

## Retire or restore a learned skill

On an explicit request to remove a learned skill, confirm its ownership marker, then move the whole skill directory to `.overseer-skill-archive/<name>/` under the operator project root, outside the active catalog. On a request to restore it, move it back to `.agents/skills/<name>/`. Check that the destination is vacant before either move. Preserve both directories on a name collision and report it. Scheduled reviews may identify duplicates or obsolete skills for retirement.
