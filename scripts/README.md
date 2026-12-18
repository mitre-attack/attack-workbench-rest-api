This directory holds utility scripts that are used for system configuration during software development.

## Release-track backref repair

`reconcileReleaseTrackBackrefs.js` repairs durable failed or pending
`workspace.release_tracks` reconciliation attempts:

```bash
npm run repair:release-track-backrefs
npm run repair:release-track-backrefs -- --limit=500
```

Use `--all` after an unclean shutdown or when legacy drift is suspected. It
reconciles all registry tracks and removes stale backrefs whose track no
longer exists:

```bash
npm run repair:release-track-backrefs -- --all
```

The script requires the normal `DATABASE_URL`, prints a JSON result, and exits
nonzero when any repair still fails.

## Preview dependencies on unresolved snapshot members

Run `node scripts/previewMemberPinDependencies.js` with `DATABASE_URL` naming the intended database and `AUDIT_DATABASE` set to that database name. Use a read-only account and a quiescent copy: the scan spans multiple collections and does not establish a transactionally consistent snapshot. It uses raw driver reads, not server startup or migration code.

The JSON report groups missing or ambiguous exact member references by revision. `block_required` means managed data depends on the revision; `block_indeterminate` means the available evidence could not prove isolation. `report_preserve` means the historical record should be reported and left alone, not deleted or repaired. Exit status is 0 for no blocker in this scope, 2 for a blocked report, and 1 when the scan could not finish. Keep reports local; they contain object and snapshot identifiers.

This checks unresolved **member** pairs, not all data integrity: it is not an export comparison, a detector for every dangling relationship, an online migration gate, or authorization to migrate. It never infers a revision from the latest object head.
