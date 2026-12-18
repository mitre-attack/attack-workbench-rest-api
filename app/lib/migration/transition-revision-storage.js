'use strict';

const { createHash } = require('node:crypto');
const { BSON } = require('mongoose').mongo;
const { verifyNumberedIndexes, pair, triple, matches } = require('./numbered-storage');
const { inspectMemberPinDependencies } = require('./member-pin-dependencies');

const names = ['attackObjects', 'relationships'];
const id = 'numbered-v1';
const full = (index) =>
  index.unique &&
  !index.sparse &&
  !index.partialFilterExpression &&
  !index.buildUUID &&
  (!index.collation || index.collation.locale === 'simple');
const key = (ref, date) => JSON.stringify([ref, date]);

// Hash the legacy image in stable document order. Only the two fields owned by
// this transition may differ on resume. Never infer ownership from edit 1 alone.
async function inventory(db, journal) {
  const hash = createHash('sha256');
  const visible = new Set();
  const lineages = new Set();
  const guards = {};
  const counts = {};
  for (const name of names) {
    const collection = db.collection(name);
    const indexes = await collection.indexes();
    const pairs = indexes.filter((i) => matches(i, pair));
    const triples = indexes.filter((i) => matches(i, triple));
    if (
      pairs.length > 1 ||
      triples.length > 1 ||
      ![...pairs, ...triples].every(full) ||
      (!pairs.length && !triples.length) ||
      (!journal && triples.length)
    ) {
      throw new Error('Unsafe revision indexes on ' + name);
    }
    guards[name] = journal?.guards[name] ?? pairs[0];
    if (pairs.length && JSON.stringify(pairs[0]) !== JSON.stringify(guards[name]))
      throw new Error('Revision guard changed');
    hash.update(name);
    counts[name] = 0;
    for await (const doc of collection.find({}).sort({ _id: 1 })) {
      const { stix, workspace } = doc;
      if (
        !stix?.id ||
        !stix.type ||
        !stix.id.startsWith(stix.type + '--') ||
        (stix.type === 'relationship') !== (name === 'relationships')
      )
        throw new Error('Invalid STIX identity on ' + name);
      if (stix.type === 'marking-definition' && stix.modified === undefined) {
        hash.update(BSON.serialize(doc));
        continue;
      }
      if (
        !(stix.modified instanceof Date) ||
        !Number.isFinite(+stix.modified) ||
        !workspace ||
        typeof workspace !== 'object' ||
        Array.isArray(workspace)
      )
        throw new Error('Invalid revision on ' + name);
      if ('edit_number' in workspace || 'legacy_revision' in workspace) {
        if (!journal || workspace.edit_number !== 1 || workspace.legacy_revision !== true)
          throw new Error('Unowned numbering on ' + name);
        delete workspace.edit_number;
        delete workspace.legacy_revision;
      }
      if (!workspace.deleted && !workspace.deleted_at) {
        visible.add(key(stix.id, stix.modified));
        lineages.add(stix.id);
      }
      hash.update(BSON.serialize(doc));
      counts[name]++;
    }
  }
  const dependencies = await inspectMemberPinDependencies(db);
  if (dependencies.blocked) throw new Error('Unresolved or indeterminate member dependencies');
  const preserved = new Set(dependencies.findings.map((p) => key(p.object_ref, p.object_modified)));
  const check = (p, scope) => {
    const k = key(p.object_ref, p.object_modified);
    if (
      p.edit_number !== undefined ||
      !(
        visible.has(k) ||
        (scope === 'members' && preserved.has(k)) ||
        (['candidates', 'staged'].includes(scope) &&
          p.object_modified === 'latest' &&
          lineages.has(p.object_ref))
      )
    ) {
      throw new Error('Unresolved ' + scope + ' selector: ' + k);
    }
  };
  for (const name of [
    ...(await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()),
  ]
    .map((c) => c.name)
    .filter(
      (n) =>
        n.startsWith('release-track--') || n.startsWith('releaseTrack') || n === 'changeOperations',
    )
    .sort()) {
    hash.update(name);
    for await (const doc of db.collection(name).find({}).sort({ _id: 1 })) {
      hash.update(BSON.serialize(doc));
      if (name.startsWith('release-track--')) {
        for (const tier of ['members', 'staged', 'candidates', 'quarantine'])
          for (const pin of doc[tier] ?? []) check(pin, tier);
      } else if (name === 'releaseTrackContentManifestEntries') {
        if (!doc.frozen_stix) check(doc, 'manifest');
        for (const pin of [doc.source, doc.target, ...(doc.discovered_from ?? [])])
          if (pin) check(pin, 'manifest dependency');
      }
    }
  }
  for (const name of names) {
    for await (const doc of db
      .collection(name)
      .find(
        {},
        { projection: { 'workspace.relationship_endpoints': 1, 'stix.x_mitre_contents': 1 } },
      )) {
      for (const pin of Object.values(doc.workspace?.relationship_endpoints ?? {}))
        check(pin, 'endpoint');
      for (const pin of doc.stix?.x_mitre_contents ?? []) check(pin, 'collection');
    }
  }
  const digest = hash.digest('hex');
  if (journal && digest !== journal.digest)
    throw new Error('Database changed since transition; refusing resume or rollback');
  return { counts, guards, digest, preserved: dependencies.findings };
}

// Offline only. The journal gates normal startup throughout both directions.
// Rebuild both old guards before removing either new one, and vice versa.
async function transition(db, action = 'preview', confirmation) {
  const records = db.collection('revisionStorageTransitions');
  const journal = await records.findOne({ _id: id });
  const plan = await inventory(db, journal);
  if (action === 'preview') return { ...plan, state: journal?.state ?? 'legacy' };
  if (!['apply', 'rollback'].includes(action) || confirmation !== plan.digest)
    throw new Error('Confirm the exact preview digest');
  // Fail closed after process death. Never time out an owner during a slow
  // index build: reclaiming the lock requires proving the writer has stopped.
  const lock = {
    _id: 'numbered-v1-owner',
    token: require('node:crypto').randomUUID(),
    action,
    started: new Date(),
  };
  try {
    await records.insertOne(lock);
  } catch (error) {
    if (error.code === 11000) throw new Error('Offline transition already owned');
    throw error;
  }
  const assertOwned = async () => {
    if (!(await records.findOne({ _id: lock._id, token: lock.token })))
      throw new Error('Lost transition ownership');
  };
  try {
    const current = await records.findOne({ _id: id });
    if (current?.state !== journal?.state || current?.digest !== journal?.digest)
      throw new Error('Transition changed during preview');
    const checked = await inventory(db, current);
    if (checked.digest !== confirmation) throw new Error('Preview changed');
    return await execute(db, records, current, checked, action, assertOwned);
  } finally {
    await records.deleteOne({ _id: lock._id, token: lock.token });
  }
}

async function execute(db, records, journal, plan, action, assertOwned) {
  await assertOwned();
  if (action === 'apply') {
    if (journal?.state === 'rolling_back') throw new Error('Finish rollback first');
    if (!journal) {
      journal = { _id: id, state: 'applying', guards: plan.guards, digest: plan.digest };
      await records.insertOne(journal);
    }
    for (const name of names) {
      await assertOwned();
      const c = db.collection(name);
      await c.updateMany(
        { 'stix.modified': { $type: 'date' }, 'workspace.edit_number': { $exists: false } },
        { $set: { 'workspace.edit_number': 1, 'workspace.legacy_revision': true } },
      );
      if (
        (await c.countDocuments({
          'stix.modified': { $type: 'date' },
          'workspace.edit_number': 1,
          'workspace.legacy_revision': true,
        })) !== plan.counts[name]
      )
        throw new Error('Numbering incomplete');
      await assertOwned();
      await c.createIndex(triple, { unique: true });
    }
    await inventory(db, journal);
    for (const name of names) {
      await assertOwned();
      const c = db.collection(name);
      if ((await c.indexes()).some((i) => matches(i, pair)))
        await c.dropIndex(plan.guards[name].name);
    }
    await verifyNumberedIndexes(db);
    await assertOwned();
    const completed = await records.updateOne(
      { _id: id, state: journal.state, digest: plan.digest },
      { $set: { state: 'ready' } },
    );
    if (completed.matchedCount !== 1) throw new Error('Transition state changed before completion');
    return { state: 'ready', counts: plan.counts };
  }
  if (!journal) throw new Error('No owned migration to reverse');
  const reversing = await records.updateOne(
    { _id: id, state: journal.state, digest: plan.digest },
    { $set: { state: 'rolling_back' } },
  );
  if (reversing.matchedCount !== 1) throw new Error('Transition state changed before rollback');
  for (const name of names) {
    await assertOwned();
    const { key, ...options } = plan.guards[name];
    await db.collection(name).createIndex(key, options);
  }
  await inventory(db, journal);
  for (const name of names) {
    await assertOwned();
    const c = db.collection(name);
    const index = (await c.indexes()).find((i) => matches(i, triple));
    if (index) await c.dropIndex(index.name);
    await assertOwned();
    await c.updateMany(
      {
        'stix.modified': { $type: 'date' },
        'workspace.edit_number': 1,
        'workspace.legacy_revision': true,
      },
      { $unset: { 'workspace.edit_number': '', 'workspace.legacy_revision': '' } },
    );
  }
  const restored = await inventory(db, null);
  if (restored.digest !== plan.digest) throw new Error('Rollback verification failed');
  await assertOwned();
  const removed = await records.deleteOne({ _id: id, state: 'rolling_back', digest: plan.digest });
  if (removed.deletedCount !== 1)
    throw new Error('Transition state changed before rollback completed');
  return { state: 'legacy', counts: plan.counts };
}
module.exports = { transition };
