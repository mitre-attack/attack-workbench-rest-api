'use strict';

const assert = require('node:assert/strict');
const request = require('supertest');
const database = require('../../../lib/database-in-memory');
const databaseConfiguration = require('../../../lib/database-configuration');
const config = require('../../../config/config');
const login = require('../../shared/login');
const objects = require('../../../models/attack-object-model');
const relationships = require('../../../models/relationship-model');

const modified = '2026-01-01T00:00:00.000Z';
const id = 'course-of-action--edc72f48-d662-4772-8a09-8be7752a02be';
const relationship = id.replace('course-of-action', 'relationship');
const path = (ref, edit, time = modified) =>
  `/api/attack-objects/${ref}/modified/${time}/edits/${edit}`;

describe('Exact edit HTTP read', function () {
  let app, cookie;
  before(async function () {
    await database.initializeConnection();
    await databaseConfiguration.checkSystemConfiguration();
    config.validateRequests.withAttackDataModel = true;
    config.validateRequests.withOpenApi = true;
    app = await require('../../../index').initializeApp();
    const session = await login.loginAnonymous(app);
    cookie = `${session.name}=${session.value}`;
    for (const [model, ref] of [
      [objects, id],
      [relationships, relationship],
    ]) {
      await model.collection.insertOne({
        stix: { id: ref, type: ref.split('--')[0], modified: new Date(modified) },
        workspace: { edit_number: 2 },
      });
    }
    await objects.collection.insertMany([
      { stix: { id, modified: new Date('2026-01-02') }, workspace: {} },
      {
        stix: { id, modified: new Date('2026-01-03') },
        workspace: { edit_number: 1, deleted: true },
      },
    ]);
  });
  after(async function () {
    await database.closeConnection();
  });
  it('requires authentication before returning stored content', async function () {
    await request(app).get(path(id, 2)).expect(401);
  });
  it('returns the exact object or relationship edit', async function () {
    for (const ref of [id, relationship]) {
      const res = await request(app).get(path(ref, 2)).set('Cookie', cookie).expect(200);
      assert.equal(res.body.stix.id, ref);
      assert.equal(res.body.workspace.edit_number, 2);
      assert.equal(res.body.stix.modified, modified);
    }
  });
  it('does not substitute a different edit, infer legacy edit 1, or return hidden edits', async function () {
    for (const url of [
      path(id, 1),
      path(id, 1, '2026-01-02T00:00:00.000Z'),
      path(id, 1, '2026-01-03T00:00:00.000Z'),
    ]) {
      await request(app).get(url).set('Cookie', cookie).expect(404);
    }
  });
  it('rejects malformed or imprecise references', async function () {
    for (const url of [
      path('invalid', 2),
      path(id, 0),
      path(id, '01'),
      path(id, '9007199254740992'),
      path(id, 2, 'latest'),
      path(id, 2, '2026-01-01T00:00:00.000001Z'),
    ]) {
      await request(app).get(url).set('Cookie', cookie).expect(400);
    }
  });
});
