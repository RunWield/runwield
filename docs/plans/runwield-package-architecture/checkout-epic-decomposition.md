# Checkout Epic decomposition

Use `checkoutEpicDecomposition` from `@runwield/plans/checkout-epic-decomposition` for Epic child draft and
finalization writes. The checkout supplies the Project context and the saved Plan name identifies the requested Epic.
[Implementation](../../../packages/plans/checkout-epic-decomposition.ts)

| Operation                                                | Request                                                                                                                                                                                      | Result                                                                                                                                                                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observe(cwd, planName)`                                 | The selected checkout and saved Epic name.                                                                                                                                                   | The durable Slicer identity, the authoritative Epic Markdown, body, attributes and revision, and saved planned-change child evidence. Retained reads include registered and locally available default-branch children. |
| `identify(cwd, planName)`                                | The selected checkout and saved Epic name.                                                                                                                                                   | The Project ID, Plan ID, and saved name that bind a Slicer conversation. Plans resolves the authoritative document and assigns an ID to an eligible older retained Epic when needed.                                   |
| `materializeDrafts(cwd, parentName, children, options?)` | Child descriptors and optional `expectedRevision` or child-name-keyed `expectedRevisions`.                                                                                                   | One saved result per draft, with its name, action, title, dependencies, metadata, and established document path. The parent keeps its status. An admitted Sequence can author draft children through this operation.   |
| `finalize(cwd, planName, children?, identity?)`          | The Epic name, optional draft descriptors, and the captured identity when a workflow holds a saved Epic. The Epic is approved, ready for decomposition, or already ready on retry.           | `ready_for_work`, the saved names of linked planned-change children, draft write results, and `alreadyReady`. For retained Plans, branch preparation can also report a ready branch and seeded children or a failure.  |
| `writeRepairDraft(cwd, epicName, request)`               | The verified Epic branch and commit, integration report path, finding count and Markdown, observed children, and the existing repair draft’s saved name, ID and revision when refreshing it. | The saved repair child name and attributes, plus any retained branch preparation result.                                                                                                                               |
| `observeRepairDraft(cwd, epicName, name)`                | The saved repair child name and its parent Epic.                                                                                                                                             | The owner-checked Plan ID and revision used when the Epic integration gate asks for a decision. Older anonymous retained drafts receive stable IDs during preparation.                                                 |
| `closeRepairDrafts(cwd, epicName, drafts, reason)`       | The observed repair drafts with saved names, IDs and revisions, and the closure reason.                                                                                                      | The first draft name whose identity or revision changed, or `undefined` when all drafts were closed.                                                                                                                   |

Plans owns the admitted package or retained checkout, stable IDs, child names, execution policy, order,
dependencies, and ticket preservation. A matching path can be regenerated only when the saved child belongs to
the selected Epic. A unique legacy numbered child keeps its name. If a verified branch has renamed a child,
its new name takes precedence over an older planning name with the same ID, including a draft with its own
delivery branch. Slicer rejects writes to the earlier name, and opening it reports the published name.
The older checkout and its edits are preserved. A foreign child at a proposed
committed branch path blocks draft writes and lifecycle advancement. An omitted target branch
inherits the Epic branch by default. A repair draft that names the Epic's effective branch inherits it, including
the canonical default when the Epic has no explicit target. Both stores compare the branch identities Git resolves.
When a relative spelling such as `origin/release` names a literal local branch, it remains distinct from
`release`. An explicit null or a different explicit target records a durable opt-out that
survives descriptor-free finalization and later branch preparation. Regeneration with an omitted target preserves a deliberate branch and
any saved opt-out. A regenerated draft with an older, separately saved target receives the same opt-out in either store. An opted-out retained child stays available from its own checkout or target. Its fresh execution
uses the child's explicit branch or the repository target, while a recorded attempt keeps its frozen branch.
For older retained drafts that predate the opt-out marker, Plans compares the saved child target with the
Epic target. An independently saved route is recorded when planning starts. A child already published on
the Epic branch keeps its published authority.
An omitted Work Kind preserves the stored value. A supplied draft revision must identify an existing saved generation. Finalization requires a
linked planned-change child and leaves each child's review and approval to its own workflow.

For the admitted Plan Store, Plans allocates the family before resolving relationships and commits it as a
recoverable package generation. Finalization returns the child names from that generation. In a retained
checkout, an authoritative registered document or target branch snapshot keeps its identity and status. Draft
materialization and finalization hold the catalog and child locks across writes and compensation. Checkout
finalization records its result in the transition journal. On failure Plans restores only known written
generations, preserves outside saves, and reports failed cleanup. An already-ready Epic can be retried with no
new drafts or with revisions to writable drafts.

Plans prepares the retained Epic branch against the committed Project and Plan identity and revision in the
selected document checkout. Git operations use the owning repository even when authors work in a linked checkout.
Plans verifies authority before each guarded write and seeds Git from the observed Markdown. It verifies the Epic identity at
the selected destination before counting branch-only children or attaching child drafts. An anonymous branch Epic
requires a shared committed authoring generation with matching creation metadata and prose. A verified branch
keeps its saved prose. Before adding a missing branch Epic, Plans checks every branch child that names it against
the independently saved child identity. A checked-out target in either the primary or a linked worktree needs a
verified committed Epic before its committed children count toward decomposition. Independently authored drafts
without a committed target copy can still qualify the Epic. An Epic with children
from an unverified branch needs independently saved children to qualify for finalization. A subsequent branch
preparation failure leaves the decomposition ready for a later retry. Repair child authoring uses the same branch owner.
Delivery on an independent target does not prevent the first inherited child from adopting the Epic branch. If
all children publish independently, deliberate reconciliation prepares the Epic branch before integration. The
canonical branch contains code history while its Plan documents stay in the Plan Store.
[Checkout Epic branches](checkout-epic-branches.md) · [Checkout Plan transactions](checkout-plan-transactions.md)

Session Runtime starts Slicer and rebuilds its tool on resume. It checks approval against the authoritative displayed revision and persists the captured Project and Plan identity
in the active transcript before dispatch. Where an older transcript has a saved Plan association, it uses that
Plan ID and the Session's Project. A name without saved identity cannot authorize finalization. The Slicer adapter
still uses the shared application Agent switch and root turn machinery. The application also retains the general
integration gate, including verification and findings formatting. It sends repair authoring intent to Plans.
[Session Runtime Slicer](../../../packages/session-runtime/slicer.ts)
