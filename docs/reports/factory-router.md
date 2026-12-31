# Factory Router proof of concept

The [Factory app](../../apps/factory/README.md) runs one standalone RunWield Router turn. The
[recipe requirements](../prd/runwield.md#factory-recipes) describe the two GitHub intake modes.
The [original runtime notes](https://github.com/RunWield/runwield/blob/df1e4ea07adffeb7010a0c090cb13b3ac46db2fa/docs/plans/factory-runtime.md)
preserve the initial design and experiments before the package migration.

## Ownership after the port

- `apps/factory` provisions a saved Project, admits GitHub issues, and runs the Go controller and worker. The
  controller records a selection before creating child runs. The worker sends the admitted request through
  `wld --mode acp` and requires a matching completion receipt.
- `apps/cli` enables the [Factory ACP extension](../prd/runwield-acp-protocol-prd.md#factory-router-operations)
  for a bound worker. `@runwield/acp` handles negotiation and request dispatch.
- `@runwield/session-runtime/factory` owns [Router execution](../prd/runwield-core-prd.md#factory-router-execution),
  receipt recovery, and GitHub publication. The Router gets only the report tool. Publication uses the saved
  result and the admitted destination. A replacement can repeat interrupted reasoning until a result is saved.

## Original Mac Studio runs

The original build ran on ARM64 Ubuntu in a Lima VM with k3s. Three direct requests returned typed `INQUIRY`
results. One test killed `wld` and restarted the controller. Another deleted the worker pod. Replacements kept
the operation IDs. The worker could neither read Secrets nor read another execution's status.

On 2026-11-17, the batch recipe selected two issues. Two separate wakes selected one issue each. All four ended
with one triage comment apiece. The operator deleted workers after admission and before the Router result on one
batch issue and one scheduled issue. Both recovered. A further wake selected nothing even though all four issues
still had the `test` label. The test issues were deleted the following day.

The first issue list was empty until the new issues became visible on GitHub. That admission remained empty.
The operator started a new batch and refreshed an expired copy of a model credential before the final independent
worker deletion test. An installation still needs an owner to maintain its credentials.

These observations describe the original build. They do not establish full-batch performance, recovery from
host failure, or guaranteed delivery after an ambiguous GitHub response. When an earlier POST might have succeeded,
the publisher looks for a matching comment and leaves the operation pending if it cannot confirm the outcome.

## Package port checks

The port was checked on the Mac Studio with the compiled Linux ARM64 CLI and Go worker in the Lima VM.
A temporary local model endpoint received only the `triage_report` tool. The test stopped the CLI process group
during the first model request. A fresh process completed the same operation using the saved input. Another
process returned the saved result without calling the endpoint. Reusing the ID with a different prompt failed.

The k3s API accepted the CRDs and tenant manifest in a server-side dry run. These checks used disposable worker
state and made no live model requests or GitHub writes. The [app's live checks](../../apps/factory/README.md#validation-and-other-clusters)
exercise pod replacement and GitHub publication on a configured deployment.
