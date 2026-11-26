# Voice features

| Feature                      | File                | Proof in `report.json`                                             |
| ---------------------------- | ------------------- | ------------------------------------------------------------------ |
| Call start and greeting      | `greeting.md`       | `opening` has one short `Voice` entry                              |
| Delegated task               | `delegated-task.md` | acknowledgement, `TaskAccepted` ... `TaskCompleted`, spoken result |
| Adding to or cancelling work | `mid-task.md`       | one task for both requests; or `TaskCancelled`                     |
| Direct answer                | `direct-answer.md`  | one `Voice` entry, no task events for that turn                    |
| Conversation                 | `conversation.md`   | her turns in a `--converse` run; no task events                    |
| Operator question            | `delegated-task.md` | `TaskQuestion`, her spoken question, then the work going on        |
