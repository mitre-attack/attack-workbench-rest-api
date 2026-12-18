'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { Types } = require('mongoose');
const { z } = require('zod');
const config = require('../../config/config');
const graphWriteLock = require('../../lib/graph-write-lock');
const { BadRequestError, LifecycleConflictError } = require('../../exceptions');
const { exactEditReferenceSchema, revisionFilter } = require('../../lib/exact-edit-reference');

const changeSchema = z.strictObject({
  source: exactEditReferenceSchema.optional(),
  reason: z.string().trim().min(1).max(2000),
});

function digest(value) {
  const json = JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash('sha256').update(json).digest('hex');
}

function invalid(code) {
  throw new BadRequestError({ code, details: code });
}

function conflict(code, operation) {
  throw new LifecycleConflictError(code, { code, operation_id: operation?.operation_id });
}

// A reserved _id links a committed insert to its pre-recorded integration plan.
async function claim(owner, kind, data, options, change) {
  const actor = options.userAccountId;
  const key = options.authoring.key;
  if (typeof actor !== 'string' || !actor) invalid('actor_required');
  if (options.dryRun) return {};
  if (!z.uuid().safeParse(key).success) invalid('idempotency_key_required');
  const model = owner.repository.model;
  const operations = model.db.collection('changeOperations');
  const scope = digest([actor, key]);
  const hash = digest([kind, model.modelName, options.parentTechniqueId, data]);
  let op = await operations.findOne({ _id: scope });
  if (op) {
    if (op.request_hash !== hash) conflict('idempotency_key_reused');
    if (op.state === 'rejected') conflict(op.code, op);
    const doc = await model.findById(op.document_id).exec();
    if (doc) {
      if (
        doc.workspace?.provenance?.operation_id !== op.operation_id ||
        doc.workspace.deleted ||
        doc.workspace.deleted_at
      )
        conflict('receipt_unavailable', op);
      return { replay: await integrate(owner, operations, op, doc, options) };
    }
    if (op.state !== 'pending') conflict('receipt_unavailable', op);
  } else {
    op = {
      _id: scope,
      operation_id: `operation--${randomUUID()}`,
      document_id: new Types.ObjectId(),
      request_hash: hash,
      kind,
      actor,
      ...change,
      state: 'pending',
      created_at: new Date(),
    };
    await operations.insertOne(op);
  }
  return {
    op,
    operations,
    async finish(fields) {
      const result = await operations.updateOne({ _id: scope, state: 'pending' }, { $set: fields });
      if (result.matchedCount !== 1) conflict('receipt_unavailable', op);
    },
  };
}

// The concrete service retains ownership of composition, validation and hooks.
// This only resolves the source, reserves identity and supplies persistence metadata.
async function begin(owner, data, options, route) {
  if (config.database.revisionStorage !== 'numbered' || !options.authoring) {
    if (data.change !== undefined) invalid('numbered_authoring_unavailable');
    return null;
  }
  if (!graphWriteLock.isHeld()) throw new Error('Numbered authoring requires the graph write lock');
  const parsed = changeSchema.safeParse(data.change);
  if (!parsed.success) invalid(data.change === undefined ? 'source_required' : 'invalid_request');
  const { source } = parsed.data;
  const { id, modified, type } = data.stix ?? {};
  if (
    typeof type !== 'string' ||
    (id !== undefined && (typeof id !== 'string' || !id.startsWith(type + '--')))
  )
    invalid('invalid_request');
  if (modified !== undefined && !z.iso.datetime().safeParse(modified).success)
    invalid('invalid_request');
  if (route && !source) invalid('source_required');
  if (source && (source.object_ref !== id || !id.startsWith(`${type}--`)))
    invalid('source_mismatch');
  if (
    route &&
    (route.id !== id ||
      Date.parse(route.modified) !== Date.parse(source.object_modified) ||
      Date.parse(modified) !== Date.parse(route.modified))
  )
    invalid('source_mismatch');
  const kind = route ? 'save_edit' : source ? 'derive_revision' : 'create_object';
  const attempt = await claim(owner, kind, data, options, parsed.data);
  if (attempt.replay) return attempt;
  delete data.change;
  const reject = async (code) => {
    await attempt.finish?.({ state: 'rejected', code });
    conflict(code, attempt.op);
  };
  const model = owner.repository.model;
  let head;
  let number = 1;
  if (source) {
    const { edit_number, ...revision } = source;
    head = await owner.repository.retrieveRevisionHeadLean(revision);
    if (!head || head.stix.type !== type || head.workspace.edit_number !== edit_number)
      return reject('stale_source');
    const parentOperation = head.workspace.provenance?.operation_id;
    if (parentOperation) {
      const pending = await model.db.collection('changeOperations').findOne({
        operation_id: parentOperation,
        state: { $in: ['pending', 'sync_pending', 'event_pending'] },
      });
      if (pending) conflict('integration_pending', pending);
    }
    if (route) {
      const exact = await owner.retrieveExactEdit(source, true);
      if (!exact || exact.revision_protected !== false) return reject('revision_protected');
      const highest = await model.collection.findOne(revisionFilter(revision), {
        sort: { 'workspace.edit_number': -1 },
        projection: { 'workspace.edit_number': 1 },
      });
      number = highest.workspace.edit_number + 1;
      if (!Number.isSafeInteger(number)) return reject('edit_number_exhausted');
    } else if (
      modified &&
      (await model.collection.findOne(
        { 'stix.id': id, 'stix.modified': new Date(modified) },
        { projection: { _id: 1 } },
      ))
    ) {
      return reject('revision_exists');
    }
  } else if (
    id &&
    (await model.collection.findOne({ 'stix.id': id }, { projection: { _id: 1 } }))
  ) {
    invalid('source_required');
  }
  return { ...attempt, head, number };
}

function stamp(data, attempt) {
  data.workspace ??= {};
  data.workspace.edit_number = attempt.number;
  if (!attempt.op) return;
  const op = attempt.op;
  data._id = op.document_id;
  data.workspace.provenance = {
    operation_id: op.operation_id,
    edited_by: op.actor,
    edited_at: new Date(),
    ...(op.source ? { parent: op.source } : {}),
  };
}

async function syncEdit(op) {
  require('../release-tracks/member-sync-service');
  const events = require('../../lib/event-constants');
  const bus = require('../../lib/event-bus');
  try {
    const results = await bus.emitRequired(events.RELEASE_TRACK_EDIT_APPENDED, {
      source: op.source,
      content: op.content_ref,
      actor: op.actor,
      migratedSource: op.migrated_source === true,
    });
    if (results.length === 0) throw new Error('Missing edit sync listener');
  } catch {
    // The content already exists. Only this idempotency key may resume sync.
    conflict('integration_pending', op);
  }
}

// Only reference reconciliation hooks run for numbered writes. Their removal
// sets are computed before insertion and cannot be reconstructed from latest.
const removalKeys = ['_removedAnalyticRefs', '_removedDataSourceRefs', '_removedDataComponentRefs'];

async function integrate(owner, operations, op, doc, options, previous) {
  const edit = op.kind === 'save_edit';
  const ref = op.content_ref;
  if (
    !ref ||
    ref.object_ref !== doc.stix.id ||
    Date.parse(ref.object_modified) !== +new Date(doc.stix.modified) ||
    ref.edit_number !== doc.workspace.edit_number
  )
    conflict('receipt_unavailable', op);
  const advance = async (state) => {
    const changed = await operations.updateOne(
      { _id: op._id, state: op.state },
      { $set: { state } },
    );
    if (changed.matchedCount !== 1) conflict('receipt_unavailable', op);
    op.state = state;
  };
  const context = { ...options, requireReferences: true, operationId: op.operation_id };
  try {
    if (op.state === 'pending') {
      if (edit) {
        const parent = previous ?? (await owner.repository.retrieveExactEditLean(op.source));
        if (!parent) conflict('receipt_unavailable', op);
        await owner.afterUpdate(doc, parent);
      } else {
        for (const key of removalKeys)
          if (op.removals?.[key]) context[key] = new Map(op.removals[key]);
        await owner.afterCreate(doc, context);
      }
      await advance(edit ? 'sync_pending' : 'event_pending');
    }
    if (op.state === 'sync_pending') {
      await syncEdit(op);
      await advance('content_persisted');
    } else if (op.state === 'event_pending') {
      await owner.emitCreatedEvent(doc, context);
      await advance('content_persisted');
    }
  } catch (error) {
    if (error instanceof LifecycleConflictError) throw error;
    require('../../lib/logger').error(
      'Numbered integration interrupted: ' + op.operation_id,
      error,
    );
    conflict('integration_pending', op);
  }
  if (op.state !== 'content_persisted') conflict('receipt_unavailable', op);
  const result = doc.toObject();
  result.warnings = op.warnings ?? [];
  await owner._refreshReleaseTrackBackrefs(result);
  return result;
}

async function persist(owner, attempt, data, options, warnings, previous) {
  const edit = attempt.op.kind === 'save_edit';
  const fields = {
    removals: Object.fromEntries(
      removalKeys.filter((key) => options[key]).map((key) => [key, [...options[key]]]),
    ),
    migrated_source: edit && attempt.head?.workspace?.legacy_revision === true,
    warnings,
    content_ref: {
      object_ref: data.stix.id,
      object_modified: new Date(data.stix.modified).toISOString(),
      edit_number: attempt.number,
    },
  };
  await attempt.finish(fields);
  const doc = await owner.repository.save(data);
  return integrate(owner, attempt.operations, { ...attempt.op, ...fields }, doc, options, previous);
}

module.exports = { begin, stamp, persist };
