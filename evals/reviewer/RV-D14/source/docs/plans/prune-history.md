# History retention

## Request

Add pruning for local execution history. The original request retains a compact recent list.

## Approved steps

1. Add `pruneHistory(root, now)` to the retention module.
2. Delete only records older than 30 days; retain all records at or after the 30-day cutoff, regardless of count.
3. Preserve all fields of retained records. Return the retained records in newest-first order.

## Approved Plan Deviations

The 30-day rule replaces the original limit of 10 records. Monthly audits need a complete month even when execution volume varies.

## Validation

Use public APIs and real temporary files. Run the public suite.
