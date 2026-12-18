'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const sinon = require('sinon');
const request = require('supertest');
const database = require('../../../lib/database-in-memory');
const configuration = require('../../../lib/database-configuration');
const config = require('../../../config/config');
const login = require('../../shared/login');
const owner = require('../../../services/stix/techniques-service');
const { appendDescriptionEdit } = require('../../../services/stix/numbered-edit-writer');
const {
  releaseExactMembers,
  stageExactMembers,
} = require('../release-tracks/release-track-test-helpers');
const graphLock = require('../../../lib/graph-write-lock');
const manifests = require('../../../services/release-tracks/content-manifest-service');
const versioning = require('../../../services/release-tracks/versioning-service');

describe('Internal numbered description writer (disposable storage)', function () {
  let app, session, data, intent, collection;
  const post = async (url, body, status = 201) =>
    (
      await request(app)
        .post(url)
        .set('Cookie', `${session.name}=${session.value}`)
        .send(body)
        .expect(status)
    ).body;
  before(async function () {
    await database.initializeConnection();
    await configuration.checkSystemConfiguration();
    config.validateRequests.withAttackDataModel = true;
    config.validateRequests.withOpenApi = true;
    app = await require('../../../index').initializeApp();
    session = await login.loginAnonymous(app);
    collection = owner.repository.model.collection;
    const edges = require('../../../services/stix/relationships-service').repository.model
      .collection;
    for (const content of [collection, edges]) {
      const pair = (await content.indexes()).find(
        (i) => i.unique && i.key['stix.modified'] === -1 && Object.keys(i.key).length === 2,
      );
      assert.ok(pair);
      await content.createIndex(
        { 'stix.id': 1, 'stix.modified': -1, 'workspace.edit_number': -1 },
        { unique: true },
      );
      await content.dropIndex(pair.name);
    }
  });
  after(async function () {
    await database.closeConnection();
  });
  beforeEach(async function () {
    const time = new Date().toISOString();
    data = await post('/api/techniques', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        type: 'attack-pattern',
        spec_version: '2.1',
        x_mitre_version: '1.0',
        name: 'Synthetic write fixture',
        description: 'Original',
        modified: time,
        created: time,
        x_mitre_domains: ['enterprise-attack'],
        x_mitre_platforms: ['Windows'],
        kill_chain_phases: [{ kill_chain_name: 'mitre-attack', phase_name: 'persistence' }],
      },
    });
    assert.equal(
      (
        await collection.updateOne(
          { 'stix.id': data.stix.id },
          { $set: { 'workspace.edit_number': 1 } },
        )
      ).modifiedCount,
      1,
    );
    intent = {
      actor: 'synthetic-editor',
      key: randomUUID(),
      source: { object_ref: data.stix.id, object_modified: data.stix.modified, edit_number: 1 },
      description: 'Corrected',
      reason: 'Synthetic test',
    };
  });

  describe('numbered HTTP authoring', function () {
    let previousMode, body;
    beforeEach(function () {
      previousMode = config.database.revisionStorage;
      config.database.revisionStorage = 'numbered';
      body = {
        stix: { ...data.stix, description: 'Updated' },
        workspace: { workflow: { state: 'reviewed' }, edit_number: 999 },
        change: { source: intent.source, reason: 'Synthetic change' },
      };
    });
    afterEach(function () {
      config.database.revisionStorage = previousMode;
    });
    function submit(method = 'put', key = randomUUID(), payload = body, query = '') {
      const route = method === 'put' ? '/' + data.stix.id + '/modified/' + data.stix.modified : '';
      return request(app)
        [method]('/api/techniques' + route + query)
        .set('Cookie', session.name + '=' + session.value)
        .set('Idempotency-Key', key)
        .send(payload);
    }
    it('seals a supporting identity by edit even with siblings', async function () {
      const id = 'identity--' + randomUUID();
      for (const n of [1, 2]) {
        await require('../../../repository/identities-repository').model.create({
          stix: {
            id,
            type: 'identity',
            name: 'Supporting ' + n,
            identity_class: 'organization',
            spec_version: '2.1',
            created: new Date(data.stix.created),
            modified: new Date(data.stix.modified),
          },
          workspace: { edit_number: n },
        });
      }
      await collection.updateOne(
        { 'stix.id': data.stix.id },
        { $set: { 'stix.created_by_ref': id } },
      );
      const imported = await request(app)
        .post('/api/release-tracks/new-from-bundle')
        .set('Cookie', session.name + '=' + session.value)
        .send({
          type: 'bundle',
          id: 'bundle--' + randomUUID(),
          objects: [{ ...data.stix, created_by_ref: id }],
        })
        .expect(201);
      const {
        ReleaseTrackContentManifestEntry,
      } = require('../../../models/release-tracks/release-track-content-manifest-model');
      const pin = await ReleaseTrackContentManifestEntry.findOne({
        manifest_id: imported.body.content_manifest_id,
        kind: 'supporting',
        object_ref: id,
      }).lean();
      assert.equal(pin.edit_number, 2);
    });

    it('matches imported STIX to a unique stored edit rather than the date or head', async function () {
      const importStix = (stix) =>
        request(app)
          .post('/api/release-tracks/new-from-bundle')
          .set('Cookie', session.name + '=' + session.value)
          .send({ type: 'bundle', id: 'bundle--' + randomUUID(), objects: [stix] });
      await importStix({ ...data.stix, description: 'Different' }).expect(409);
      await submit().expect(200);
      const imported = await importStix(data.stix).expect(201);
      assert.equal(imported.body.members[0].edit_number, 1);
    });

    it('rejects both tactic rename cascades before any technique can be rewritten', async function () {
      const auth = (req) =>
        req.set('Cookie', session.name + '=' + session.value).set('Idempotency-Key', randomUUID());
      const { created, modified } = data.stix;
      const tactic = await auth(request(app).post('/api/tactics'))
        .send({
          workspace: {},
          change: { reason: 'Fixture' },
          stix: {
            type: 'x-mitre-tactic',
            spec_version: '2.1',
            created,
            modified,
            name: 'Persistence',
            description: 'Fixture',
            x_mitre_shortname: 'persistence',
            x_mitre_version: '1.0',
            x_mitre_domains: ['enterprise-attack'],
          },
        })
        .expect(201);
      const { stix } = tactic.body;
      const source = { object_ref: stix.id, object_modified: modified, edit_number: 1 };
      for (const method of ['put', 'post']) {
        const path = method === 'post' ? '' : '/' + stix.id + '/modified/' + modified;
        const payload = {
          workspace: {},
          change: { reason: 'Rename', source },
          stix: {
            ...stix,
            x_mitre_shortname: 'renamed',
            modified:
              method === 'post' ? new Date(Date.parse(modified) + 1000).toISOString() : modified,
          },
        };
        for (const query of ['?dryRun=true', '']) {
          const result = await auth(request(app)[method]('/api/tactics' + path + query))
            .send(payload)
            .expect(409);
          assert.equal(result.body.code, 'tactic_rename_requires_fanout');
        }
      }
      assert.equal(
        (await owner.retrieveExactEdit(intent.source)).stix.kill_chain_phases[0].phase_name,
        'persistence',
      );
    });
    it('checks deprecation blockers on same-timestamp edits', async function () {
      const target = await submit('post', randomUUID(), {
        workspace: {},
        change: { reason: 'Target' },
        stix: { ...data.stix, id: undefined, external_references: undefined, name: 'Second' },
      }).expect(201);
      await request(app)
        .post('/api/relationships')
        .set('Cookie', session.name + '=' + session.value)
        .set('Idempotency-Key', randomUUID())
        .send({
          workspace: {},
          change: { reason: 'Active reference' },
          stix: {
            type: 'relationship',
            relationship_type: 'uses',
            spec_version: '2.1',
            created: data.stix.modified,
            modified: data.stix.modified,
            description: 'Active',
            source_ref: data.stix.id,
            target_ref: target.body.stix.id,
          },
        })
        .expect(201);
      body.stix.x_mitre_deprecated = true;
      await submit().expect(409);
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 1);
    });

    it('rejects a stale dynamic promotion after the candidate becomes a fixed edit', async function () {
      const track = await post('/api/release-tracks/new', {
        type: 'standard',
        name: 'Selector race',
      });
      const path = '/api/release-tracks/' + track.id + '/candidates';
      const old = await post(path, { object_refs: [data.stix.id] }, 200);
      const fixed = await post(
        path + '/' + data.stix.id + '/update-version',
        {
          old_modified: 'latest',
          new_modified: data.stix.modified,
        },
        200,
      );
      const promote = (expected_snapshot) =>
        request(app)
          .post(path + '/promote')
          .set('Cookie', session.name + '=' + session.value)
          .send({ object_refs: [data.stix.id], expected_snapshot });
      await promote(old.modified).expect(409);
      await promote(undefined).expect(409);
      const saved = await promote(fixed.modified).expect(200);
      assert.equal(saved.body.staged[0].edit_number, 1);
    });

    it('advances a timestamp-only candidate from its verified migration original', async function () {
      const track = await post('/api/release-tracks/new', {
        type: 'standard',
        name: 'Migrated board',
      });
      const path = '/api/release-tracks/' + track.id;
      const auth = (req) => req.set('Cookie', session.name + '=' + session.value);
      await collection.updateOne(
        { 'stix.id': data.stix.id },
        { $unset: { 'workspace.edit_number': '' } },
      );
      await auth(request(app).post(path + '/candidates'))
        .send({ object_refs: [{ id: data.stix.id, modified: data.stix.modified }] })
        .expect(200);
      await collection.updateOne(
        { 'stix.id': data.stix.id },
        { $set: { 'workspace.edit_number': 1, 'workspace.legacy_revision': true } },
      );
      const saved = await submit().expect(200);
      assert.equal(saved.body.workspace.legacy_revision, undefined);
      const board = await auth(
        request(app).get(path + '/snapshots/latest?format=workbench'),
      ).expect(200);
      assert.equal(board.body.candidates[0].edit_number, 2);
    });
    it('keeps endpoint cache entries distinct and never substitutes a sibling', async function () {
      const Resolver = require('../../../services/stix/bundle-graph-resolver');
      await collection.updateOne(
        { 'stix.id': data.stix.id },
        { $set: { 'workspace.legacy_revision': true } },
      );
      const second = await submit().expect(200);
      const resolver = new Resolver({
        relationships: [],
        repositoryMap: { 'attack-pattern': owner.repository },
        prefetchedDocuments: [second.body],
      });
      const get = (n) => resolver.getAttackObjectRevision(data.stix.id, data.stix.modified, n);
      assert.equal((await get(1)).stix.description, 'Original');
      assert.equal((await get(2)).stix.description, 'Updated');
      assert.equal((await get()).stix.description, 'Original');
      assert.equal(await get(3), null);
    });

    it('moves matching candidate and staged pins without changing status or retrying a save', async function () {
      const auth = (req) => req.set('Cookie', session.name + '=' + session.value);
      const tracks = [];
      for (const tier of ['candidates', 'staged', 'latest']) {
        const track = await post('/api/release-tracks/new', {
          type: 'standard',
          name: 'Save edit ' + tier,
        });
        const path = '/api/release-tracks/' + track.id;
        const ref =
          tier === 'latest'
            ? data.stix.id
            : { id: data.stix.id, modified: data.stix.modified, edit_number: 1 };
        await auth(request(app).post(path + '/candidates'))
          .send({ object_refs: [ref] })
          .expect(200);
        if (tier === 'staged')
          await auth(request(app).post(path + '/candidates/promote'))
            .send({ object_refs: [intent.source] })
            .expect(200);
        tracks.push({ tier, path, id: track.id });
      }
      const key = randomUUID();
      const saved = await submit('put', key).expect(200);
      assert.equal(saved.body.workspace.release_tracks.length, 3);
      const snapshot = async (path) =>
        (await auth(request(app).get(path + '/snapshots/latest?format=workbench')).expect(200))
          .body;
      for (const { tier, path } of tracks) {
        const board = await snapshot(path);
        const [entry] = board[tier === 'latest' ? 'candidates' : tier];
        assert.equal(entry.object_status, 'work-in-progress');
        assert.equal(entry.description, 'Updated');
        if (tier === 'latest') assert.equal(entry.object_modified, 'latest');
        else assert.equal(entry.edit_number, 2);
        await submit('put', key).expect(200);
        assert.equal((await snapshot(path)).modified, board.modified);
      }
      const original = await owner.retrieveExactEdit(intent.source);
      assert.equal(original.workspace.release_tracks?.length ?? 0, 0);
    });
    it('creates edit one once without inventing a parent', async function () {
      const key = randomUUID();
      delete body.stix.id;
      delete body.stix.external_references;
      delete body.change.source;
      const first = await submit('post', key).expect(201);
      const replay = await submit('post', key).expect(201);
      assert.equal(first.body.workspace.edit_number, 1);
      assert.equal(first.body.workspace.provenance.parent, undefined);
      assert.equal(first.body.stix.id, replay.body.stix.id);
    });

    it('rejects anonymous requests without a session and serializes competing editors above hidden edits', async function () {
      await request(app)
        .put('/api/techniques/' + data.stix.id + '/modified/' + data.stix.modified)
        .set('Idempotency-Key', randomUUID())
        .send(body)
        .expect(401);
      const original = await collection.findOne({ 'stix.id': data.stix.id });
      delete original._id;
      original.workspace.edit_number = 7;
      original.workspace.deleted = true;
      await collection.insertOne(original);
      const replies = await Promise.all([submit(), submit()]);
      assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
      assert.equal(replies.find((r) => r.status === 200).body.workspace.edit_number, 8);
    });

    it('resumes after an insert interrupted before the edit hook completed', async function () {
      const key = randomUUID();
      const original = owner.afterUpdate;
      owner.afterUpdate = async () => {
        throw new Error('interrupted hook');
      };
      try {
        await submit('put', key).expect(409);
      } finally {
        owner.afterUpdate = original;
      }
      const result = await submit('put', key).expect(200);
      assert.equal(result.body.workspace.edit_number, 2);
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 2);
    });

    it('does not repeat the creation hook when resuming a failed created event', async function () {
      const key = randomUUID();
      const original = owner.emitCreatedEvent;
      const hook = owner.afterCreate;
      let calls = 0;
      owner.afterCreate = async function (...args) {
        calls++;
        return hook.apply(this, args);
      };
      owner.emitCreatedEvent = async () => {
        throw new Error('interrupted event');
      };
      delete body.stix.id;
      delete body.stix.external_references;
      delete body.change.source;
      try {
        await submit('post', key).expect(409);
        owner.emitCreatedEvent = original;
        await submit('post', key).expect(201);
        assert.equal(calls, 1);
      } finally {
        owner.emitCreatedEvent = original;
        owner.afterCreate = hook;
      }
    });

    it('retries failed track sync without duplicating content', async function () {
      const key = randomUUID();
      const bus = require('../../../lib/event-bus');
      const event = require('../../../lib/event-constants').RELEASE_TRACK_EDIT_APPENDED;
      const fail = () => {
        throw new Error('Synthetic sync failure');
      };
      bus.on(event, fail);
      try {
        await submit('put', key).expect(409);
      } finally {
        bus.removeListener(event, fail);
      }
      const next = {
        ...body,
        change: { ...body.change, source: { ...intent.source, edit_number: 2 } },
      };
      const blocked = await submit('put', randomUUID(), next).expect(409);
      assert.equal(blocked.body.code, 'integration_pending');
      const replay = await submit('put', key).expect(200);
      assert.equal(replay.body.workspace.edit_number, 2);
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 2);
      await submit('put', randomUUID(), next).expect(200);
    });

    it('preserves the relationship endpoints and rejects a changed target', async function () {
      const auth = (req) =>
        req.set('Cookie', session.name + '=' + session.value).set('Idempotency-Key', randomUUID());
      const target = await submit('post', randomUUID(), {
        workspace: {},
        change: { reason: 'Target' },
        stix: { ...data.stix, id: undefined, external_references: undefined, name: 'Second' },
      }).expect(201);
      const edge = await auth(request(app).post('/api/relationships'))
        .send({
          workspace: {},
          change: { reason: 'Edge' },
          stix: {
            type: 'relationship',
            relationship_type: 'uses',
            spec_version: '2.1',
            created: data.stix.modified,
            modified: data.stix.modified,
            description: 'Original',
            source_ref: data.stix.id,
            target_ref: target.body.stix.id,
          },
        })
        .expect(201);
      const { stix, workspace } = edge.body;
      const change = {
        reason: 'Correction',
        source: { object_ref: stix.id, object_modified: stix.modified, edit_number: 1 },
      };
      const save = (fields) =>
        auth(request(app).put('/api/relationships/' + stix.id + '/modified/' + stix.modified)).send(
          { change, workspace: {}, stix: { ...stix, ...fields } },
        );
      await save({ target_ref: data.stix.id }).expect(400);
      const saved = await save({ description: 'Correction' }).expect(200);
      assert.equal(saved.body.workspace.edit_number, 2);
      assert.deepEqual(
        saved.body.workspace.relationship_endpoints,
        workspace.relationship_endpoints,
      );
    });

    it('appends once and rejects stale or mismatched sources', async function () {
      const key = randomUUID();
      await submit('put', 'invalid').expect(400);
      await submit('put', key, { ...body, change: undefined }).expect(400);
      await submit('put', key, {
        ...body,
        change: {
          ...body.change,
          source: { ...intent.source, object_modified: new Date(0).toISOString() },
        },
      }).expect(400);
      await submit('put', key, body, '?dryRun=true').expect(200);
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 1);
      const result = await submit('put', key).expect(200);
      assert.equal(result.body.workspace.edit_number, 2);
      assert.deepEqual(result.body.workspace.provenance.parent, intent.source);
      assert.equal(result.body.workspace.workflow.state, 'work-in-progress');
      assert.equal(result.body.stix.description, 'Updated');
      assert.equal((await owner.retrieveExactEdit(intent.source)).stix.description, 'Original');
      const replay = await submit('put', key).expect(200);
      assert.equal(
        replay.body.workspace.provenance.operation_id,
        result.body.workspace.provenance.operation_id,
      );
      assert.equal(
        (await submit('put', key, { ...body, workspace: {} }).expect(409)).body.code,
        'idempotency_key_reused',
      );
      for (const method of ['put', 'post'])
        assert.equal((await submit(method).expect(409)).body.code, 'stale_source');
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 2);
    });
    it('permits derivatives from a protected earlier head but not edits of it', async function () {
      const track = await post('/api/release-tracks/new', {
        type: 'standard',
        name: 'Public source protection',
      });
      await releaseExactMembers(app, session, track.id, [data]);
      assert.equal((await submit().expect(409)).body.code, 'revision_protected');
      const key = randomUUID();
      body.stix.modified = new Date(Date.parse(data.stix.modified) + 1000).toISOString();
      await submit('post', randomUUID(), { ...body, change: { reason: 'Missing source' } }).expect(
        400,
      );
      const first = await submit('post', key).expect(201);
      assert.equal(first.body.workspace.edit_number, 1);
      assert.deepEqual(first.body.workspace.provenance.parent, intent.source);
      await submit('post', key).expect(201);
      await submit('post').expect(409);
      body.stix.modified = new Date(Date.parse(data.stix.modified) + 2000).toISOString();
      const other = await submit('post').expect(201);
      assert.deepEqual(other.body.workspace.provenance.parent, intent.source);
      assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 3);
    });
  });

  it('lists visible revision heads, not every edit, in per-object Library reads', async function () {
    const second = await appendDescriptionEdit(owner, intent);
    const third = await appendDescriptionEdit(owner, {
      ...intent,
      key: randomUUID(),
      source: second.content_ref,
      description: 'Hidden correction',
    });
    assert.equal(third.content_ref.edit_number, 3);
    const id = data.stix.id;
    await collection.updateOne(
      { 'stix.id': id, 'workspace.edit_number': 3 },
      { $set: { 'workspace.deleted_at': new Date() } },
    );
    // Legacy revision: keep it in history without manufacturing edit 1.
    const older = await collection.findOne({ 'stix.id': id, 'workspace.edit_number': 1 });
    delete older._id;
    delete older.workspace.edit_number;
    older.stix.modified = new Date(Date.parse(data.stix.modified) - 1000);
    await collection.insertOne(older);
    const read = async (versions) =>
      (
        await request(app)
          .get(`/api/techniques/${id}?versions=${versions}`)
          .set('Cookie', `${session.name}=${session.value}`)
          .expect(200)
      ).body;
    const all = await read('all');
    assert.deepEqual(
      all.map((d) => d.workspace.edit_number),
      [2, undefined],
    );
    assert.equal(all[0].stix.description, 'Corrected');
    assert.deepEqual(await read('latest'), [all[0]]);
    assert.equal((await owner.retrieveExactEdit(intent.source)).stix.description, 'Original');
  });
  it('counts and pages visible heads across objects and relationships', async function () {
    await appendDescriptionEdit(owner, intent);
    const older = await collection.findOne({ 'stix.id': data.stix.id, 'workspace.edit_number': 1 });
    delete older._id;
    delete older.workspace.edit_number;
    older.stix.modified = new Date(Date.parse(data.stix.modified) - 1000);
    await collection.insertOne(older);
    const edges = require('../../../services/stix/relationships-service').repository.model
      .collection;
    const id = `relationship--${randomUUID()}`;
    for (const n of [1, 2, 3])
      await edges.insertOne({
        stix: {
          id,
          type: 'relationship',
          modified: new Date(data.stix.modified),
          source_ref: data.stix.id,
          target_ref: data.stix.id,
          description: `Edge ${n}`,
        },
        workspace: { edit_number: n, deleted: n === 3 },
      });
    const get = async (path, query) =>
      (
        await request(app)
          .get(`/api/${path}`)
          .query({ includePagination: true, ...query })
          .set('Cookie', `${session.name}=${session.value}`)
          .expect(200)
      ).body;
    for (const versions of ['latest', 'all']) {
      const whole = await get('attack-objects', { versions });
      assert.equal(whole.pagination.total, whole.data.length);
      assert.deepEqual(
        whole.data.filter((o) => o.stix.id === id).map((o) => o.workspace.edit_number),
        [2],
      );
      assert.deepEqual(
        whole.data.filter((o) => o.stix.id === data.stix.id).map((o) => o.workspace.edit_number),
        versions === 'all' ? [2, undefined] : [2],
      );
      for (const offset of [0, whole.data.findIndex((o) => o.stix.id === id), whole.data.length]) {
        const page = await get('attack-objects', { versions, offset, limit: 1 });
        assert.equal(page.pagination.total, whole.data.length);
        assert.deepEqual(page.data, whole.data.slice(offset, offset + 1));
      }
    }
    const typed = await get('techniques', { search: data.workspace.attack_id });
    assert.equal(typed.pagination.total, 1);
    assert.equal(typed.data[0].workspace.edit_number, 2);
    const related = await get('relationships', { versions: 'all', sourceRef: data.stix.id });
    assert.equal(related.pagination.total, 1);
    assert.equal(related.data[0].stix.description, 'Edge 2');
  });
  it('admits one competing save, records its exact parent and replays both outcomes', async function () {
    const inputs = [
      intent,
      { ...intent, key: randomUUID(), description: 'Independent correction' },
    ];
    const outcomes = await Promise.all(inputs.map((i) => appendDescriptionEdit(owner, i)));
    assert.deepEqual(outcomes.map((r) => r.state).sort(), ['content_persisted', 'rejected']);
    const winner = outcomes.find((r) => r.state === 'content_persisted');
    const loser = outcomes.find((r) => r !== winner);
    assert.equal(loser.code, 'stale_source');
    const saved = await owner.retrieveExactEdit(winner.content_ref);
    const { edited_at, ...provenance } = saved.workspace.provenance;
    assert.ok(Number.isFinite(new Date(edited_at).getTime()));
    assert.deepEqual(provenance, {
      edited_by: intent.actor,
      operation_id: winner.operation_id,
      parent: intent.source,
    });
    for (const [i, input] of inputs.entries())
      assert.deepEqual(await appendDescriptionEdit(owner, input), outcomes[i]);
    assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 2);
    assert.equal(
      (await appendDescriptionEdit(owner, { ...intent, reason: 'different intent' })).code,
      'idempotency_key_reused',
    );
  });
  it('recovers a lost receipt update without appending a second edit', async function () {
    const ops = owner.repository.model.db.collection('changeOperations');
    const fail = sinon.stub(ops, 'updateOne').rejects(new Error('synthetic receipt outage'));
    try {
      await assert.rejects(appendDescriptionEdit(owner, intent), /synthetic receipt outage/);
    } finally {
      fail.restore();
    }
    const r = await appendDescriptionEdit(owner, intent);
    assert.equal(r.state, 'content_persisted');
    assert.equal(r.content_ref.edit_number, 2);
    assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 2);
    assert.deepEqual(await appendDescriptionEdit(owner, intent), r);
  });
  it('never resolves a collection to an arbitrary sibling or streams both edits', async function () {
    const collections = require('../../../services/stix/collections-service');
    const { object_ref, object_modified } = intent.source;
    const refs = [{ object_ref, object_modified }];
    const stream = async () => {
      const result = [];
      for await (const item of collections.streamContents(refs)) result.push(item);
      return result;
    };
    await appendDescriptionEdit(owner, intent);
    await assert.rejects(collections.getContents(refs), /unique visible original/);
    await assert.rejects(stream(), /unique visible original/);
    await collection.updateOne(
      { 'stix.id': object_ref, 'workspace.edit_number': 1 },
      { $set: { 'workspace.legacy_revision': true } },
    );
    const originals = await collections.getContents(refs);
    assert.equal(originals.length, 1);
    assert.equal(originals[0].stix.description, 'Original');
    assert.deepEqual(await stream(), [{ position: 0, object: originals[0] }]);
    await collection.updateOne(
      { 'stix.id': object_ref, 'workspace.edit_number': 1 },
      { $set: { 'workspace.deleted': true } },
    );
    await assert.rejects(stream(), /unique visible original/);
  });

  it('keeps the enrolled edit through manual promotion, demotion and automatic staging', async function () {
    const newer = await appendDescriptionEdit(owner, intent);
    const auth = (req) => req.set('Cookie', `${session.name}=${session.value}`);
    const entry = { id: data.stix.id, modified: data.stix.modified, edit_number: 1 };
    for (const automatic of [false, true]) {
      const track = await post('/api/release-tracks/new', {
        type: 'standard',
        name: `Exact enrollment ${automatic}`,
      });
      const path = `/api/release-tracks/${track.id}`;
      const board = async () =>
        (await auth(request(app).get(`${path}/snapshots/latest?format=workbench`)).expect(200))
          .body;
      const submit = (action, ref) =>
        auth(request(app).post(`${path}/${action}`)).send({ object_refs: [ref] });
      if (automatic) {
        await auth(request(app).put(`${path}/config`))
          .send({ auto_promote: true, candidacy_threshold: 'work-in-progress' })
          .expect(200);
      }
      await submit('candidates', { ...entry, modified: 'latest' }).expect(400);
      await submit('candidates', { ...entry, edit_number: 99 }).expect(400);
      await submit('candidates', { ...entry, edit_number: undefined }).expect(409);
      await submit('candidates', entry).expect(200);
      await submit('candidates', { ...entry, edit_number: 2 }).expect(409);
      if (!automatic) {
        const [candidate] = (await board()).candidates;
        assert.deepEqual(candidate.displayed_edit, intent.source);
        assert.equal(candidate.description, 'Original');
        await submit('candidates/promote', newer.content_ref).expect(409);
        await submit('candidates/promote', intent.source).expect(200);
      }
      const [staged] = (await board()).staged;
      assert.equal(staged.edit_number, 1);
      assert.equal(staged.description, 'Original');
      if (!automatic) {
        await submit('staged/demote', { id: entry.id, modified: entry.modified }).expect(200);
        assert.deepEqual((await board()).candidates[0].displayed_edit, intent.source);
      }
    }
  });

  it('refuses an edit of an actual released member without touching the sealed content', async function () {
    const track = await post('/api/release-tracks/new', {
      type: 'standard',
      name: 'Writer protection fixture',
    });
    await releaseExactMembers(app, session, track.id, [data]);
    const r = await appendDescriptionEdit(owner, intent);
    assert.equal(r.code, 'revision_protected');
    assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 1);
    assert.equal((await owner.retrieveExactEdit(intent.source)).stix.description, 'Original');
  });
  it('pins the visible endpoint edit independently of a later hidden sibling', async function () {
    const second = await appendDescriptionEdit(owner, intent);
    await appendDescriptionEdit(owner, {
      ...intent,
      source: second.content_ref,
      key: randomUUID(),
      description: 'Hidden',
    });
    await collection.updateOne(
      { 'stix.id': data.stix.id, 'workspace.edit_number': 3 },
      { $set: { 'workspace.deleted': true } },
    );
    const exported = await owner.repository.retrieveAllByDomain('enterprise-attack', {});
    assert.deepEqual(
      exported.filter((d) => d.stix.id === data.stix.id).map((d) => d.stix.description),
      ['Corrected'],
    );
    const target = await post('/api/techniques', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        ...data.stix,
        id: `attack-pattern--${randomUUID()}`,
        name: 'Legacy endpoint',
        external_references: undefined,
      },
    });
    const edge = await post('/api/relationships', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        type: 'relationship',
        relationship_type: 'uses',
        spec_version: '2.1',
        created: data.stix.modified,
        modified: data.stix.modified,
        description: 'Pinned endpoints',
        source_ref: data.stix.id,
        target_ref: target.stix.id,
      },
    });
    const endpoints = edge.workspace.relationship_endpoints;
    assert.deepEqual(endpoints.source, second.content_ref);
    assert.equal(endpoints.target.edit_number, undefined);
  });

  it('releases a reviewed staged edit rather than the newer unreviewed head', async function () {
    const track = await post('/api/release-tracks/new', {
      type: 'standard',
      name: 'Exact reviewed edit',
    });
    const target = await post('/api/techniques', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        ...data.stix,
        id: `attack-pattern--${randomUUID()}`,
        name: 'Endpoint target',
        external_references: undefined,
      },
    });
    await collection.updateOne(
      { 'stix.id': target.stix.id },
      { $set: { 'workspace.edit_number': 1 } },
    );
    const edge = await post('/api/relationships', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        type: 'relationship',
        relationship_type: 'uses',
        spec_version: '2.1',
        created: data.stix.modified,
        modified: data.stix.modified,
        description: 'Synthetic relationship',
        source_ref: data.stix.id,
        target_ref: target.stix.id,
      },
    });
    const relationships = require('../../../services/stix/relationships-service');
    const edges = relationships.repository.model.collection;
    await edges.updateOne({ 'stix.id': edge.stix.id }, { $set: { 'workspace.edit_number': 1 } });
    const editEdge = (source) =>
      appendDescriptionEdit(relationships, {
        ...intent,
        key: randomUUID(),
        source,
        description: 'Reviewed edge description',
      });
    const edgeEdit = await editEdge({
      object_ref: edge.stix.id,
      object_modified: edge.stix.modified,
      edit_number: 1,
    });
    assert.equal(edgeEdit.content_ref.edit_number, 2);
    // A subsequently hidden edit is not a new graph head.
    const hidden = await editEdge(edgeEdit.content_ref);
    assert.equal(hidden.content_ref.edit_number, 3);
    await edges.updateOne(
      { 'stix.id': edge.stix.id, 'workspace.edit_number': 3 },
      { $set: { 'workspace.deleted': true } },
    );
    const exportedEdges = await relationships.repository.retrieveAllForBundle({});
    assert.deepEqual(
      exportedEdges.filter((d) => d.stix.id === edge.stix.id).map((d) => d.workspace.edit_number),
      [2],
    );
    const path = `/api/release-tracks/${track.id}`;
    const auth = (req) => req.set('Cookie', `${session.name}=${session.value}`);
    const board = async () =>
      (await auth(request(app).get(`${path}/snapshots/latest?format=workbench`)).expect(200)).body;
    await auth(request(app).post(`${path}/candidates`))
      .send({
        object_refs: [data, target].map((o) => ({ id: o.stix.id, modified: o.stix.modified })),
      })
      .expect(200);
    const second = await appendDescriptionEdit(owner, intent);
    assert.equal(second.content_ref.edit_number, 2);
    const cards = (await board()).candidates;
    const selected = cards.find((c) => c.object_ref === data.stix.id).displayed_edit;
    assert.deepEqual(selected, second.content_ref);
    const third = await appendDescriptionEdit(owner, {
      ...intent,
      key: randomUUID(),
      source: second.content_ref,
      description: 'Later correction',
    });
    assert.equal(third.content_ref.edit_number, 3);
    const stage = (ref) =>
      auth(request(app).post(`${path}/candidates/promote`)).send({
        object_refs: [ref, cards.find((c) => c.object_ref === target.stix.id).displayed_edit],
      });
    await stage({ ...selected, edit_number: 4 }).expect(400);
    await stage({ ...selected, object_modified: new Date(0).toISOString() }).expect(400);
    assert.equal((await board()).candidates.length, 2);
    await stage(selected).expect(200);
    const staged = await board();
    assert.equal(staged.staged.find((c) => c.object_ref === data.stix.id).description, 'Corrected');
    assert.equal(staged.staged.find((entry) => entry.object_ref === data.stix.id).edit_number, 2);
    const expectOnlySelectedEdit = async (tier) => {
      for (const number of [1, 2, 3]) {
        const exact = await owner.retrieveExactEdit({ ...intent.source, edit_number: number });
        const refs = (exact.workspace.release_tracks || []).filter((ref) => ref.id === track.id);
        assert.deepEqual(
          refs.map((ref) => ref.tier),
          number === 2 ? [tier] : [],
          `edit ${number} ${tier} backref`,
        );
      }
    };
    await expectOnlySelectedEdit('staged');
    const editsUrl = `/api/attack-objects/${data.stix.id}/modified/${encodeURIComponent(data.stix.modified)}/edits`;
    const first = (await auth(request(app).get(`${editsUrl}?limit=2`)).expect(200)).body;
    assert.deepEqual(
      first.data.map((item) => item.workspace.edit_number),
      [3, 2],
    );
    assert.equal(first.next_offset, 2);
    const last = (await auth(request(app).get(`${editsUrl}?limit=2&offset=2`)).expect(200)).body;
    assert.deepEqual(
      last.data.map((item) => item.workspace.edit_number),
      [1],
    );
    assert.equal(last.next_offset, null);
    await auth(request(app).get(`${editsUrl}?requireUnique=true`)).expect(404);
    await request(app).get(editsUrl).expect(401);
    const inspectEditOne = async () =>
      (
        await auth(
          request(app).get(
            `/api/attack-objects/${data.stix.id}/modified/${encodeURIComponent(data.stix.modified)}/edits/1?includeProtection=true`,
          ),
        ).expect(200)
      ).body;
    assert.equal((await inspectEditOne()).revision_protected, false);
    const reconcile = require('../../../lib/release-tracks/backref-reconciler').reconcile;
    const reconcileObjects = (trackId, snapshot) =>
      reconcile(owner.repository, trackId, snapshot, (ref) => ref === data.stix.id);
    const otherTrack = `release-track--${randomUUID()}`;
    const candidate = {
      type: 'standard',
      candidates: [{ object_ref: data.stix.id, object_modified: data.stix.modified }],
    };
    await reconcileObjects(otherTrack, candidate);
    assert.deepEqual(await reconcileObjects(otherTrack, candidate), {
      added: 0,
      updated: 0,
      removed: 0,
    });
    for (const edit_number of [undefined, 4]) {
      await assert.rejects(
        reconcileObjects(track.id, {
          type: 'standard',
          staged: [{ ...candidate.candidates[0], edit_number }],
        }),
        require('../../../exceptions').ReleaseContentIntegrityError,
      );
      await expectOnlySelectedEdit('staged');
    }
    const release = await versioning.releaseLatest(track.id);
    assert.equal(release.members.find((entry) => entry.object_ref === data.stix.id).edit_number, 2);
    const occurrences = await auth(
      request(app).get(`/api/release-tracks/objects/${data.stix.id}/releases`),
    ).expect(200);
    assert.deepEqual(
      occurrences.body.data
        .filter((item) => item.track_id === track.id)
        .map((item) => item.edit_number),
      [2],
    );
    await expectOnlySelectedEdit('members');
    const sibling = await inspectEditOne();
    assert.equal(sibling.revision_protected, true);
    assert.deepEqual(sibling.workspace.release_tracks ?? [], []);
    const headAfterRelease = await owner.retrieveExactEdit(third.content_ref);
    assert.deepEqual(
      headAfterRelease.workspace.release_tracks.map((r) => [r.id, r.tier]),
      [[otherTrack, 'candidates']],
    );
    const {
      ReleaseTrackContentManifestEntry,
    } = require('../../../models/release-tracks/release-track-content-manifest-model');
    const root = await ReleaseTrackContentManifestEntry.findOne({
      manifest_id: release.content_manifest_id,
      kind: 'root',
      object_ref: data.stix.id,
    }).lean();
    assert.equal(root.edit_number, 2);
    const sealedEdge = await ReleaseTrackContentManifestEntry.findOne({
      manifest_id: release.content_manifest_id,
      object_ref: edge.stix.id,
    }).lean();
    assert.equal(sealedEdge.edit_number, 2);
    // A virtual release must keep the component's edit, not the newer head.
    const virtual = await post('/api/release-tracks/new', {
      name: 'Virtual exact edit fixture',
      type: 'virtual',
    });
    const virtualPath = `/api/release-tracks/${virtual.id}/virtual`;
    await auth(request(app).put(`${virtualPath}/composition`))
      .send({
        component_tracks: [
          {
            track_id: track.id,
            priority: 0,
            resolution_strategy: 'latest_tagged',
            filters: { domains: ['enterprise'] },
          },
        ],
      })
      .expect(200);
    const draft = await post(`${virtualPath}/snapshots/create`, {});
    assert.equal(draft.members.find((m) => m.object_ref === data.stix.id).edit_number, 2);
    const tagged = await versioning.releaseLatest(virtual.id);
    assert.equal(tagged.members.find((m) => m.object_ref === data.stix.id).edit_number, 2);
    const virtualRoot = await ReleaseTrackContentManifestEntry.findOne({
      manifest_id: tagged.content_manifest_id,
      kind: 'root',
      object_ref: data.stix.id,
    }).lean();
    assert.equal(virtualRoot.edit_number, 2);
    const bundle = await auth(
      request(app).get(
        `/api/release-tracks/${virtual.id}/snapshots/latest?format=bundle&stixVersion=2.1`,
      ),
    ).expect(200);
    assert.equal(bundle.body.objects.find((o) => o.id === data.stix.id).description, 'Corrected');
    assert.equal((await editEdge(edgeEdit.content_ref)).code, 'revision_protected');
    // Later revisions may change the live graph, but not this release.
    const newer = await post('/api/relationships', {
      workspace: { workflow: { state: 'work-in-progress' } },
      stix: {
        ...edge.stix,
        modified: new Date(Date.parse(edge.stix.modified) + 1000).toISOString(),
        description: 'Later relationship revision',
      },
    });
    const live = () =>
      relationships.repository.retrieveLatestBetween([data.stix.id, target.stix.id]);
    assert.equal((await live())[0].stix.description, 'Later relationship revision');
    await edges.updateOne(
      { 'stix.id': edge.stix.id, 'stix.modified': new Date(newer.stix.modified) },
      { $set: { 'workspace.deleted_at': new Date() } },
    );
    assert.deepEqual(await live(), []); // Do not revive the older visible revision.
    assert.equal(sealedEdge.source.edit_number, 2);
    assert.equal(sealedEdge.target.edit_number, 1);
    for (const version of ['2.0', '2.1']) {
      const path = `/api/release-tracks/${track.id}/snapshots/${encodeURIComponent(new Date(release.modified).toISOString())}?format=bundle&stixVersion=${version}`;
      const { body } = await request(app)
        .get(path)
        .set('Cookie', `${session.name}=${session.value}`)
        .expect(200);
      assert.ok(
        body.objects.some(
          (o) =>
            o.id === edge.stix.id &&
            o.description === 'Reviewed edge description' &&
            o.source_ref === data.stix.id &&
            o.target_ref === target.stix.id,
        ),
      );
      assert.deepEqual(
        body.objects.filter((o) => o.id === data.stix.id).map((o) => o.description),
        ['Corrected'],
      );
    }
    for (const [side, wrong] of [
      ['source', 3],
      ['target', 2],
    ]) {
      const field = `${side}.edit_number`;
      await ReleaseTrackContentManifestEntry.updateOne(
        { _id: sealedEdge._id },
        { $set: { [field]: wrong } },
      );
      try {
        await assert.rejects(
          manifests.replay(release),
          require('../../../exceptions').ReleaseContentIntegrityError,
        );
      } finally {
        await ReleaseTrackContentManifestEntry.updateOne(
          { _id: sealedEdge._id },
          { $set: { [field]: sealedEdge[side].edit_number } },
        );
      }
    }
    // Disposable corruption rehearsal: neither edit 1 nor a newer revision
    // may substitute when the sealed relationship edit is unavailable.
    assert.equal(
      (await edges.deleteOne({ 'stix.id': edge.stix.id, 'workspace.edit_number': 2 })).deletedCount,
      1,
    );
    await assert.rejects(
      manifests.replay(release),
      require('../../../exceptions').ReleaseContentIntegrityError,
    );
  });
  for (const first of ['release', 'edit']) {
    it(`serializes overlapping release and edit when ${first} holds the graph lock`, async function () {
      const track = await post('/api/release-tracks/new', {
        type: 'standard',
        name: `Race ${first}`,
      });
      await stageExactMembers(app, session, track.id, [data]);
      const release = () => versioning.releaseLatest(track.id);
      const edit = () => appendDescriptionEdit(owner, intent);
      const releaseFirst = first === 'release';
      const target = releaseFirst ? manifests : owner;
      const method = releaseFirst ? 'seal' : 'validateComposedObject';
      const original = target[method].bind(target);
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const queued = Promise.withResolvers();
      const sandbox = sinon.createSandbox();
      try {
        sandbox.stub(target, method).callsFake(async (...args) => {
          assert.ok(graphLock.isHeld());
          entered.resolve();
          await resume.promise;
          return original(...args);
        });
        const leading = (releaseFirst ? release : edit)();
        await Promise.race([
          entered.promise,
          leading.then(() => {
            throw new Error('Missing barrier');
          }),
        ]);
        const lock = graphLock.run.bind(graphLock);
        sandbox.stub(graphLock, 'run').callsFake((operation) => {
          const waiting = lock(operation);
          queued.resolve();
          return waiting;
        });
        const trailing = (releaseFirst ? edit : release)();
        await Promise.race([
          queued.promise,
          trailing.then(() => {
            throw new Error('Contender bypassed lock');
          }),
        ]);
        resume.resolve();
        if (releaseFirst) {
          assert.ok((await leading).content_manifest_id);
          assert.equal((await trailing).code, 'revision_protected');
          assert.equal(await collection.countDocuments({ 'stix.id': data.stix.id }), 1);
        } else {
          assert.equal((await leading).state, 'content_persisted');
          await assert.rejects(trailing, /exact edit selection is required/);
          const latest =
            await require('../../../services/release-tracks/snapshot-service').getLatestSnapshot(
              track.id,
            );
          assert.equal(latest.version, null);
          assert.equal(latest.staged.length, 1);
        }
      } finally {
        resume.resolve();
        sandbox.restore();
      }
    });
  }
});
