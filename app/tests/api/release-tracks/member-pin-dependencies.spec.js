'use strict';

const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  mongo: { MongoClient },
} = require('mongoose');
const { inspectMemberPinDependencies } = require('../../../lib/migration/member-pin-dependencies');

describe('Member pin dependency preview', function () {
  let server, client, db;
  const registered = 'release-track--registered';
  const historical = 'release-track--historical';
  const date = new Date('2020-01-01T00:00:00Z');
  const pin = { object_ref: 'attack-pattern--synthetic', object_modified: date };
  before(async function () {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    db = client.db('synthetic');
  });
  after(async function () {
    await client?.close();
    await server?.stop();
  });
  beforeEach(async function () {
    await db.dropDatabase();
    for (const c of ['attackObjects', 'relationships', 'releaseTrackContentManifestEntries'])
      await db.createCollection(c);
    await db
      .collection('releaseTrackRegistry')
      .insertOne({ track_id: registered, tagged_releases: [{ snapshot_modified: date }] });
    await db.collection('releaseTrackContentManifests').insertOne({
      manifest_id: 'm',
      state: 'active',
      track_id: registered,
      snapshot_modified: date,
    });
    await db.collection(registered).insertOne({
      id: registered,
      modified: date,
      version: '1.0',
      content_manifest_id: 'm',
      members: [],
    });
    await db
      .collection(historical)
      .insertOne({ id: historical, modified: date, version: '1.0', members: [pin] });
  });
  it('reports an isolated historical pin without changing the snapshot', async function () {
    const before = await db.collection(historical).findOne();
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.blocked, false);
    assert.equal(r.findings[0].disposition, 'report_preserve');
    assert.deepEqual(await db.collection(historical).findOne(), before);
  });
  it('blocks the identical pin when a retained release selects the historical component', async function () {
    await db
      .collection(registered)
      .updateOne(
        {},
        { $set: { version_history: [{ component_versions: { [historical]: '1.0' } }] } },
      );
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.blocked, true);
    assert.equal(r.findings[0].disposition, 'block_required');
  });
  it('blocks when an unresolved dependency prevents proof of isolation', async function () {
    await db.collection(registered).updateOne(
      {},
      {
        $set: {
          composition_resolution: {
            component_snapshots: [{ track_id: historical, resolved_snapshot_id: new Date(0) }],
          },
        },
      },
    );
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.blocked, true);
    assert.equal(r.findings[0].disposition, 'block_indeterminate');
  });
  it('replays by manifest identity without requiring its sealing origin or a draft predecessor for the audit', async function () {
    const origin = new Date(0);
    await db
      .collection('releaseTrackContentManifests')
      .updateOne({}, { $set: { snapshot_modified: origin } });
    await db.collection(registered).insertOne({
      id: registered,
      modified: new Date(1),
      version: null,
      content_manifest_id: 'm',
      release_source_modified: origin,
    });
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.blocked, false);
    assert.equal(r.findings[0].disposition, 'report_preserve');
  });
  it('still requires the preserved source draft for a tagged standard release', async function () {
    await db
      .collection(registered)
      .updateOne({}, { $set: { type: 'standard', release_source_modified: new Date(0) } });
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.blocked, true);
    assert.equal(r.findings[0].disposition, 'block_indeterminate');
  });
  it('blocks an independent pending-manifest endpoint pin', async function () {
    await db.collection('releaseTrackContentManifests').insertOne({
      manifest_id: 'pending',
      state: 'pending',
      track_id: registered,
      snapshot_modified: date,
    });
    await db
      .collection('releaseTrackContentManifestEntries')
      .insertOne({ manifest_id: 'pending', source: pin });
    const r = await inspectMemberPinDependencies(db);
    assert.equal(r.findings[0].disposition, 'block_required');
    assert.deepEqual(r.findings[0].required_by, ['manifest:pending']);
  });
});
