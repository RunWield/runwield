---
name: saved-plan-orientation
---

## Opening a Saved Plan

**Resume planning**, **Return to planning**, and a handoff such as “Continue planning the saved Plan” open a saved Plan
or Epic. Assume the user has not seen the Plan for some time or did not write it. A handoff does not authorize an edit.

1. **Read first.** Use `read_plan`. In native RunWield, an Epic or Sequence lists its children. For a child, read the
   parent by ID to get the sibling list and statuses. Check relevant code and documents. Do not search the Plan Store folder.
2. **Orient the user in one reply.** Name this Plan and state its status. Summarize its purpose in two or three
   sentences. Explain its place in the Epic or Sequence, including the parent and sibling or child Plans with their
   statuses. Explain what is still open and what looks risky or out of date.
3. **Recommend a next step, then ask.** Start a sentence with “I recommend” and name one concrete next step. If evidence
   is missing, recommend how to resolve the first open decision. Use one focused question as the last sentence of your
   reply. Ask for one decision only, even if other decisions are related.

End your turn after the question. Do not use `user_interview` on the opening turn.
Do not call `write_plan` or edit any Plan until the user answers.
