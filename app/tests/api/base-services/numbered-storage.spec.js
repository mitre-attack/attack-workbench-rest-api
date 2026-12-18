'use strict';

const { expect } = require('expect');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const run = promisify(require('node:child_process').execFile);
const mongoose = require('mongoose');
const database = require('../../../lib/database-in-memory');
const {
  verifyNumberedIndexes,
  verifyStartupStorage,
} = require('../../../lib/migration/numbered-storage');

const pair = { 'stix.id': 1, 'stix.modified': -1 };
const triple = { ...pair, 'workspace.edit_number': -1 };

describe('Numbered storage recovery', function () {
  let db;
  before(async function () {
    await database.initializeConnection();
    db = mongoose.connection.getClient().db(`recovery_${randomUUID()}`);
  });

  after(async function () {
    if (db) await db.dropDatabase();
    await database.closeConnection();
  });

  it('resumes interrupted numbering, restores original guards and refuses rollback after a write', async function () {
    const { transition } = require('../../../lib/migration/transition-revision-storage');
    const fixture = mongoose.connection.getClient().db('transition_' + randomUUID());
    try {
      for (const name of [
        'releaseTrackRegistry',
        'releaseTrackContentManifests',
        'releaseTrackContentManifestEntries',
      ])
        await fixture.createCollection(name);
      for (const name of ['attackObjects', 'relationships']) {
        await fixture
          .collection(name)
          .createIndex(pair, { unique: true, name: 'original', background: true });
      }
      const objects = fixture.collection('attackObjects');
      const modified = new Date();
      const ref = 'attack-pattern--' + randomUUID();
      await objects.insertMany([
        { stix: { id: ref, type: 'attack-pattern', modified }, workspace: {} },
        {
          stix: { id: 'attack-pattern--' + randomUUID(), type: 'attack-pattern', modified },
          workspace: { deleted: true },
        },
        {
          stix: { id: 'marking-definition--' + randomUUID(), type: 'marking-definition' },
          workspace: {},
        },
      ]);
      const edges = fixture.collection('relationships');
      const pin = { object_ref: ref, object_modified: modified };
      await edges.insertOne({
        stix: { id: 'relationship--' + randomUUID(), type: 'relationship', modified },
        workspace: { relationship_endpoints: { source: pin, target: pin } },
      });
      const before = await objects.find().toArray();
      const plan = await transition(fixture);
      await expect(transition(fixture, 'apply', 'wrong')).rejects.toThrow(/digest/);
      await expect(objects.find().toArray()).resolves.toEqual(before);
      await fixture.collection('revisionStorageTransitions').insertOne({
        _id: 'numbered-v1',
        state: 'applying',
        guards: plan.guards,
        digest: plan.digest,
      });
      await objects.updateOne(
        { 'stix.id': ref },
        { $set: { 'workspace.edit_number': 1, 'workspace.legacy_revision': true } },
      );
      await expect(verifyStartupStorage(fixture, 'legacy')).rejects.toThrow(/Incomplete offline/);
      await transition(fixture, 'apply', plan.digest);
      await verifyStartupStorage(fixture, 'numbered');
      expect(await objects.countDocuments({ 'workspace.legacy_revision': true })).toBe(2);
      expect(await edges.countDocuments({ 'workspace.edit_number': 1 })).toBe(1);
      const journal = fixture.collection('revisionStorageTransitions');
      await journal.insertOne({ _id: 'numbered-v1-owner', token: 'other' });
      for (const action of ['apply', 'rollback']) {
        await expect(transition(fixture, action, plan.digest)).rejects.toThrow(/already owned/);
      }
      await expect(verifyStartupStorage(fixture, 'numbered')).rejects.toThrow(/already owned/);
      await journal.deleteOne({ _id: 'numbered-v1-owner', token: 'other' });
      await expect(verifyStartupStorage(fixture, 'legacy')).rejects.toThrow(/numbered journal/);
      await transition(fixture, 'apply', plan.digest);
      await transition(fixture, 'rollback', plan.digest);
      await verifyStartupStorage(fixture, 'legacy');
      expect(await objects.find().toArray()).toEqual(before);
      await transition(fixture, 'apply', plan.digest);
      await objects.insertOne({
        stix: { id: ref, type: 'attack-pattern', modified },
        workspace: { edit_number: 2 },
      });
      await expect(transition(fixture, 'rollback', plan.digest)).rejects.toThrow(
        /Unowned numbering/,
      );
      await verifyStartupStorage(fixture, 'numbered');
    } finally {
      await fixture.dropDatabase();
    }
  });

  it('rejects populated legacy restores without pair guards or with numbered residue', async function () {
    const fixture = mongoose.connection.getClient().db('partial_' + randomUUID());
    try {
      const objects = fixture.collection('attackObjects');
      await objects.insertOne({ stix: { id: 'test', modified: new Date() }, workspace: {} });
      await expect(verifyStartupStorage(fixture, 'legacy')).rejects.toThrow(/pair guard/);
      await objects.createIndex(pair, { unique: true });
      await verifyStartupStorage(fixture, 'legacy');
      await objects.updateOne({}, { $set: { 'workspace.edit_number': 1 } });
      await expect(verifyStartupStorage(fixture, 'legacy')).rejects.toThrow(/numbered content/);
    } finally {
      await fixture.dropDatabase();
    }
  });

  it('rejects incomplete guards and never treats an index name as proof', async function () {
    const objects = db.collection('attackObjects');
    const relationships = db.collection('relationships');
    await objects.createIndex(triple, { unique: true });
    await db.createCollection('relationships');
    for (const options of [
      {},
      { unique: true, sparse: true },
      { unique: true, partialFilterExpression: { 'workspace.edit_number': { $exists: true } } },
    ]) {
      await relationships.createIndex(triple, { ...options, name: 'edit_guard' });
      await expect(verifyNumberedIndexes(db)).rejects.toThrow(/relationships/);
      await relationships.dropIndex('edit_guard');
    }
    await relationships.createIndex(triple, { unique: true });
    const legacy = await objects.createIndex(pair, { unique: true });
    await expect(verifyNumberedIndexes(db)).rejects.toThrow(/Legacy.*attackObjects/);
    await objects.dropIndex(legacy);
    await verifyNumberedIndexes(db);
  });

  it('checks both storage modes and rejects partial numbering before startup', async function () {
    const storage = mongoose.connection.getClient().db(`startup_${randomUUID()}`);
    try {
      await verifyStartupStorage(storage, 'legacy');
      for (const name of ['attackObjects', 'relationships']) {
        await storage.collection(name).createIndex(triple, { unique: true });
      }
      await expect(verifyStartupStorage(storage, 'legacy')).rejects.toThrow(/Refusing legacy/);
      await storage.collection('attackObjects').insertOne({ stix: { type: 'marking-definition' } });
      const relationships = storage.collection('relationships');
      const { insertedId } = await relationships.insertOne({ workspace: { deleted: true } });
      await expect(verifyStartupStorage(storage, 'numbered')).rejects.toThrow(/Incomplete/);
      for (const number of [0, 1.5, '1', [1], Number.MAX_SAFE_INTEGER + 1]) {
        await relationships.updateOne(
          { _id: insertedId },
          { $set: { 'workspace.edit_number': number } },
        );
        await expect(verifyStartupStorage(storage, 'numbered')).rejects.toThrow(/Incomplete/);
      }
      await relationships.updateOne({ _id: insertedId }, { $set: { 'workspace.edit_number': 1 } });
      await verifyStartupStorage(storage, 'numbered');
    } finally {
      await storage.dropDatabase();
    }
  });

  it('opens both models in a fresh process without rebuilding legacy indexes', async function () {
    const fixture = mongoose.connection.getClient().db(`startup_${randomUUID()}`);
    const uri = `mongodb://127.0.0.1:${mongoose.connection.port}/${fixture.databaseName}`;
    const probe = `
      const mongoose = require('mongoose');
      (async () => {
        await require('./app/lib/database-connection').initializeConnection({
          databaseUrl: process.argv[1], numberedRecovery: true,
        });
        await require('./app/models/attack-object-model').init();
        await require('./app/models/relationship-model').init();
        await mongoose.disconnect();
      })().catch(error => {
        console.error(mongoose.connection.readyState, error.message);
        process.exit(1);
      });`;
    const start = () => run(process.execPath, ['-e', probe, uri], { timeout: 5000 });
    try {
      const collections = ['attackObjects', 'relationships'].map((name) =>
        fixture.collection(name),
      );
      for (const collection of collections) {
        await collection.insertMany(
          [1, 2].map((number) => ({
            stix: { id: 'synthetic', modified: new Date(0) },
            workspace: { edit_number: number },
          })),
        );
      }
      await collections[0].createIndex(triple, { unique: true });
      await expect(start()).rejects.toThrow(/0 Missing full unique edit index on relationships/);
      await collections[1].createIndex(triple, { unique: true });
      const indexes = () => Promise.all(collections.map((collection) => collection.indexes()));
      const before = await indexes();
      await start();
      expect(await indexes()).toEqual(before);
    } finally {
      await fixture.dropDatabase();
    }
  });
});
