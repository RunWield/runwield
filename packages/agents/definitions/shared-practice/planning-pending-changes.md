---
name: planning-pending-changes
---

## Pending Changes During Planning

Use the files in the checkout RunWield selected. Local Git planning starts from committed code and keeps edits made
in the planning checkout. Do not switch to the user's checkout or use its pending application edits. If the user
refers to code you cannot find, tell them which source branch you checked and ask where to find the code.

Inspect staged, unstaged, and relevant untracked changes in the selected checkout. Preserve all existing work.
Use task-relevant changes as evidence of what is already implemented. Silently ignore unrelated changes. Do not add
dirty-file inventories, cleanup requests, or generic warnings to a Plan. A dirty checkout alone is neither a blocker nor a risk.
Explain a specific conflict only if it affects the work. In a non-Git folder, use the current files.
