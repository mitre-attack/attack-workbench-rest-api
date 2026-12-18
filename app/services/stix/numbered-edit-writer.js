'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { Types } = require('mongoose');
const { z } = require('zod');
const graphWriteLock = require('../../lib/graph-write-lock');
const { revisionFilter, exactEditReferenceSchema } = require('../../lib/exact-edit-reference');
const BaseService = require('../meta-classes/base.service');
const { MemberPinnedRevisionError, SnapshotGraphPinnedRevisionError } = require('../../exceptions');

// Internal storage slice only: no HTTP route, migration, or implicit index installation.
// The caller is the authorized owning service, never an arbitrary client-selected model.
const intent = z.strictObject({
  actor: z.string().min(1),
  key: z.uuid(),
  source: exactEditReferenceSchema,
  description: z.string().min(1),
  reason: z.string().min(1),
});
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receipt = (op) => ({
  operation_id: op.operation_id,
  state: op.state,
  ...(op.code ? { code: op.code } : {}),
  ...(op.content_ref ? { content_ref: op.content_ref } : {}),
});

async function appendDescriptionEdit(owner, request) {
  const { actor, key, source, description, reason } = intent.parse(request);
  const { edit_number, ...revision } = source;
  const pair = revisionFilter(revision);
  const model = owner.repository.model;
  const operations = model.db.collection('changeOperations');
  const scope = digest([actor, key]); // DB supplies workspace scope; never scope by target or verb.
  const hash = digest([
    'append_description',
    model.modelName,
    revision.object_ref,
    pair['stix.modified'].toISOString(),
    edit_number,
    description,
    reason,
  ]);
  return graphWriteLock.run(async () => {
    let op = await operations.findOne({ _id: scope });
    if (op && op.request_hash !== hash)
      return { state: 'rejected', code: 'idempotency_key_reused' };
    if (op && op.state !== 'pending') return receipt(op);
    if (!op) {
      op = {
        _id: scope,
        operation_id: `operation--${randomUUID()}`,
        kind: 'append_description',
        actor,
        reason,
        source,
        request_hash: hash,
        state: 'pending',
        document_id: new Types.ObjectId(),
        created_at: new Date(),
      };
      await operations.insertOne(op);
    }
    const finish = async (fields) => {
      await operations.updateOne({ _id: scope }, { $set: fields });
      return receipt({ ...op, ...fields });
    };
    // The reserved document ID links a persisted edit to the attempt even if its receipt
    // update failed. Recover before checking mutable head or protection state.
    const persisted = await model.collection.findOne(
      { _id: op.document_id },
      { projection: { 'workspace.provenance.operation_id': 1, 'workspace.edit_number': 1 } },
    );
    if (persisted) {
      if (persisted.workspace?.provenance?.operation_id !== op.operation_id)
        throw new Error('Edit receipt identity mismatch');
      return finish({
        state: 'content_persisted',
        content_ref: { ...revision, edit_number: persisted.workspace.edit_number },
      });
    }
    // Read all edits of THIS revision: old member backrefs and tombstoned high-water
    // numbers cannot be inferred from the visible head alone. No historical ancestry guessing.
    const pins = await model
      .find(pair)
      .setOptions({ strictQuery: false })
      .select(
        'stix.id stix.modified workspace.edit_number workspace.release_tracks workspace.deleted workspace.deleted_at',
      )
      .sort({ 'workspace.edit_number': -1 })
      .lean()
      .exec();
    if (
      !pins.length ||
      pins.some(
        (p) => !Number.isSafeInteger(p.workspace?.edit_number) || p.workspace.edit_number < 1,
      )
    )
      return finish({ state: 'rejected', code: 'source_unavailable' });
    const head = pins.find((p) => !p.workspace.deleted && !p.workspace.deleted_at);
    if (!head || head.workspace.edit_number !== edit_number)
      return finish({ state: 'rejected', code: 'stale_source' });
    try {
      await BaseService.assertNotMemberPinned(
        {
          stix: head.stix,
          workspace: { release_tracks: pins.flatMap((p) => p.workspace.release_tracks || []) },
        },
        'edited',
      );
      await BaseService.assertNotGraphPinned(head, 'edited');
    } catch (error) {
      if (
        !(
          error instanceof MemberPinnedRevisionError ||
          error instanceof SnapshotGraphPinnedRevisionError
        )
      )
        throw error;
      return finish({ state: 'rejected', code: 'revision_protected' });
    }
    const number = pins[0].workspace.edit_number + 1;
    if (!Number.isSafeInteger(number))
      return finish({ state: 'rejected', code: 'edit_number_exhausted' });
    const doc = await model.collection.findOne({ _id: head._id });
    doc.stix.description = description;
    const validation = await owner.validateComposedObject(JSON.parse(JSON.stringify(doc)));
    if (validation.errors.length) return finish({ state: 'rejected', code: 'content_invalid' });
    doc._id = op.document_id;
    delete doc.__v;
    delete doc.workspace.release_tracks; // Pending track integration must not claim applied membership.
    delete doc.workspace.legacy_revision;
    doc.workspace.edit_number = number;
    doc.workspace.provenance = {
      operation_id: op.operation_id,
      parent: source,
      edited_by: actor,
      edited_at: new Date(),
    };
    await model.collection.insertOne(doc);
    return finish({
      state: 'content_persisted',
      content_ref: { ...revision, edit_number: number },
    });
  });
}

module.exports = { appendDescriptionEdit };
