'use strict';

const assert = require('node:assert/strict');
const { exactEditFilter } = require('../../../lib/exact-edit-reference');

const ref = {
  object_ref: 'course-of-action--edc72f48-d662-4772-8a09-8be7752a02be',
  object_modified: '2026-11-30T10:00:00.123Z',
  edit_number: 2,
};

describe('Exact edit identity', function () {
  it('selects all three components, without selecting the lineage or revision head', function () {
    assert.deepEqual(exactEditFilter(ref), {
      'stix.id': ref.object_ref,
      'stix.modified': new Date(ref.object_modified),
      'workspace.edit_number': 2,
    });
    assert.notDeepEqual(exactEditFilter(ref), exactEditFilter({ ...ref, edit_number: 1 }));
  });

  it('accepts relationship and ATT&CK custom object identities', function () {
    for (const prefix of ['relationship', 'x-mitre-tactic']) {
      const object_ref = ref.object_ref.replace('course-of-action', prefix);
      assert.equal(exactEditFilter({ ...ref, object_ref })['stix.id'], object_ref);
    }
  });

  it('does not round another timestamp into this revision', function () {
    assert.deepEqual(
      exactEditFilter({ ...ref, object_modified: '2026-11-30T10:00:00.123000Z' }),
      exactEditFilter(ref),
    );
    assert.throws(() =>
      exactEditFilter({ ...ref, object_modified: '2026-11-30T10:00:00.123001Z' }),
    );
  });

  it('rejects incomplete, dynamic, or malformed identities', function () {
    for (const field of Object.keys(ref)) {
      const incomplete = { ...ref };
      delete incomplete[field];
      assert.throws(() => exactEditFilter(incomplete));
    }
    for (const patch of [
      { object_ref: 'invalid' },
      { object_modified: 'latest' },
      { edit_number: '2' },
      { edit_number: 0 },
      { edit_number: 1.5 },
      { edit_number: Number.MAX_SAFE_INTEGER + 1 },
      { latest: true },
    ])
      assert.throws(() => exactEditFilter({ ...ref, ...patch }));
  });
});
