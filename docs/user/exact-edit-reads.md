# Read a numbered edit

Use `GET /api/attack-objects/{stixId}/modified/{modified}/edits/{editNumber}` when you need the content of one particular edit, including for a relationship. This route requires the same authenticated visitor-or-higher or read-only service access as an ordinary object read. Use the STIX ID, the revision's exact UTC timestamp and a positive decimal edit number.

A successful response contains the selected `stix` and `workspace` data, including `workspace.edit_number`. Invalid selectors return `400`. An unknown, hidden or unnumbered edit returns `404`; Workbench never substitutes the latest edit. Existing unnumbered data is not automatically edit 1. The existing version routes still serve legacy reads; this endpoint does not renumber data or enable edit writes.

To browse revisions rather than inspect a particular edit, use a per-object read such as `GET /api/techniques/{stixId}?versions=all`. It returns one row per visible revision, newest revision first. Each row contains the highest visible edit of that revision, or the original unnumbered document for a legacy revision. `versions=latest` returns only the first such row. For example, hiding edit 3 leaves edit 2 visible in revision history; it does not turn edit 2 into edit 3 or change what a sealed release references.

Add `?includeProtection=true` to the exact-edit URL to request `revision_protected`. This flag describes the whole revision; `workspace.release_tracks` describes only the selected edit’s current track memberships. For example, if edit 2 was released, edit 1 can have no memberships and still return `revision_protected: true`. A `false` value is a point-in-time release protection check, not a grant of write permission. A failed check is not a `false` result.
