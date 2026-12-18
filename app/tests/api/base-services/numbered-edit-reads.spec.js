'use strict';

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const BaseRepository = require('../../../repository/_base.repository');

// Deliberately do NOT use production models/indexes. This fixture represents the future
// multi-edit storage shape while exercising real Mongoose casting, discrimination and sorting.
// Unknown edit fields + strictQuery match the pre-migration application setting.
describe('Numbered edit repository reads', function () {
  let mongo, conn, repo, model;
  const ref = {
    object_ref: 'course-of-action--edc72f48-d662-4772-8a09-8be7752a02be',
    object_modified: '2026-11-30T10:00:00.000Z',
  };
  const later = { ...ref, object_modified: '2026-12-01T00:00:00.000Z' };
  const doc = (r, n, extra = {}) => ({
    __t: 'MitigationFixture',
    stix: { id: r.object_ref, modified: new Date(r.object_modified) },
    workspace: { ...(n === undefined ? {} : { edit_number: n }), ...extra },
  });
  before(async function () {
    mongo = await MongoMemoryServer.create();
    conn = await mongoose.createConnection(mongo.getUri()).asPromise();
    const base = conn.model(
      'ContentFixture',
      new mongoose.Schema({ stix: { id: String } }, { strictQuery: true }),
    );
    model = base.discriminator('MitigationFixture', new mongoose.Schema({}));
    repo = new BaseRepository(model);
  });
  after(async function () {
    await conn?.close();
    await mongo?.stop();
  });
  beforeEach(async function () {
    await model.collection.deleteMany({});
  });

  it('keeps the exact edit fixed while the selected revision head advances', async function () {
    await model.collection.insertOne(doc(ref, 1));
    assert.equal((await repo.retrieveRevisionHeadLean(ref)).workspace.edit_number, 1);
    await model.collection.insertMany([
      doc(later, 7),
      doc(ref, 3),
      doc(ref, 2),
      { ...doc(ref, 9), __t: 'OtherFixture' },
    ]);
    assert.equal((await repo.retrieveRevisionHeadLean(ref)).workspace.edit_number, 3);
    const oldest = await repo.retrieveExactEditLean({ ...ref, edit_number: 1 });
    assert.equal(oldest.workspace.edit_number, 1);
    assert.equal(oldest._id, undefined);
    assert.equal(await repo.retrieveExactEditLean({ ...ref, edit_number: 7 }), null);
  });
  it('skips hidden edits without substituting another edit for an exact request', async function () {
    await model.collection.insertMany([
      doc(ref, 1),
      doc(ref, 2, { deleted: true }),
      doc(ref, 3, { deleted_at: new Date() }),
    ]);
    assert.equal((await repo.retrieveRevisionHeadLean(ref)).workspace.edit_number, 1);
    for (const n of [2, 3])
      assert.equal(await repo.retrieveExactEditLean({ ...ref, edit_number: n }), null);
  });
  it('resolves visible heads by timestamp then edit and keeps backrefs edit-specific', async function () {
    await model.collection.insertMany([
      doc(ref, 2, { release_tracks: [{ id: 'old' }] }),
      doc(ref, 4, { deleted: true }),
      doc(ref, 3, { release_tracks: [{ id: 'new' }] }),
      doc(later, 1, { deleted_at: new Date() }),
    ]);
    assert.equal((await repo.retrieveLatestByStixIdLean(ref.object_ref)).workspace.edit_number, 3);
    const head = await repo.retrieveOneByVersion(ref.object_ref, ref.object_modified);
    assert.equal(head.toObject().workspace.edit_number, 3);
    assert.deepEqual(
      await repo.retrieveBackrefsByVersionLean(ref.object_ref, ref.object_modified, 2),
      [{ id: 'old' }],
    );
    assert.equal(
      await repo.retrieveBackrefsByVersionLean(ref.object_ref, ref.object_modified),
      undefined,
    );
  });
  it('does not invent an edit number for legacy content', async function () {
    await model.collection.insertOne(doc(ref));
    assert.equal(await repo.retrieveExactEditLean({ ...ref, edit_number: 1 }), null);
    assert.equal(await repo.retrieveRevisionHeadLean(ref), null);
    assert.ok(await repo.retrieveOneByVersion(ref.object_ref, ref.object_modified));
  });
  it('rejects floating, incomplete, or overloaded selectors', async function () {
    await assert.rejects(repo.retrieveRevisionHeadLean({ ...ref, object_modified: 'latest' }));
    await assert.rejects(repo.retrieveRevisionHeadLean({ ...ref, edit_number: 2 }));
    await assert.rejects(repo.retrieveExactEditLean(ref));
  });
});
