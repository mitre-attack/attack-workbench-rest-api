# Saving numbered content

This contract applies to numbered storage only. Legacy PUT is still a metadata update. Do not switch an existing database to numbered mode to try these requests.

Use the ordinary type-specific POST and PUT routes with a full `stix` object and `workspace`. Add a top-level `change` object. For example, after reading a synthetic mitigation, use its stored reference:

```json
{
  "change": {
    "reason": "Correct the description",
    "source": {
      "object_ref": "course-of-action--102f783e-4cb3-4947-8142-83a40a29e40c",
      "object_modified": "2026-01-01T00:00:00.000Z",
      "edit_number": 1
    }
  }
}
```

Use the API number, not the drawer label: Edit 0 is stored as 1. Supply a new UUID in `Idempotency-Key` for each write. `?dryRun=true` validates without saving or reserving a key. It does not reserve the source: another editor can save before you do.

- **First creation:** POST with a reason and no source. The first edit has no parent.
- **Save an edit:** PUT to `/{id}/modified/{modified}`. The path and STIX identity must match the source. The server appends a document, preserving the revision timestamp and workflow state. Matching standard-track candidate and staged pins advance without a new review decision. A floating `latest` selector stays floating. A release-protected revision cannot be edited, even when the selected edit has no track backrefs.
- **Create a revision:** POST using the same ID and a new modification timestamp. The source can be the head of an older or protected revision. New revision placement follows track policy. This does not replace earlier release content.

Changing a tactic’s `x_mitre_shortname` is blocked in numbered mode. The legacy cascade can change previously released techniques. A separate operation to derive affected technique revisions is not yet available.

For manual promotion, send `expected_snapshot` from the displayed board along with the candidate selectors. A stale board returns 409; reload it and compare the selections. An unchanged floating selector still follows `latest`.

If the source is stale, compare the current head before submitting a new request. Do not silently substitute it. On a lost response, retry the same payload and key as the same user. A changed request needs a new key. If track synchronization is pending, content may already exist: retry the identical operation, not a new save. If the conflict persists, retain the operation ID for investigation. A process interruption before the hook outcome was recorded may require operator reconciliation. A content receipt is not proof of review or release.
