'use strict';

const AbstractRepository = require('./_abstract.repository');
const _ = require('lodash');
const regexValidator = require('../lib/regex');
const { lastUpdatedByQueryHelper } = require('../lib/request-parameter-helper');
const { exactEditFilter, revisionFilter } = require('../lib/exact-edit-reference');
const {
  DatabaseError,
  DuplicateIdError,
  BadlyFormattedParameterError,
  MissingParameterError,
} = require('../exceptions');

const logger = require('../lib/logger');

// Only for Library and authoring reads. Historical pins are never resolved by sorting.
function visibleHead(model, selector) {
  return model
    .findOne({ ...selector, 'workspace.deleted': { $ne: true }, 'workspace.deleted_at': null })
    .setOptions({ strictQuery: false })
    .sort({ 'stix.modified': -1, 'workspace.edit_number': -1 });
}

function revisionConditions(entries) {
  return entries.map(({ object_ref, object_modified }) => {
    if (typeof object_ref !== 'string')
      throw new BadlyFormattedParameterError({ parameterName: 'object_ref' });
    return {
      'stix.id': object_ref,
      'stix.modified': object_modified == null ? null : new Date(object_modified),
    };
  });
}

class BaseRepository extends AbstractRepository {
  constructor(model) {
    super();
    this.model = model;
  }

  // Library lists count logical rows before paginating, never storage edits.
  // Apply user filters AFTER head selection so an obsolete edit cannot match.
  static libraryHeads(versions = 'latest') {
    return [
      { $match: { 'workspace.deleted': { $ne: true }, 'workspace.deleted_at': null } },
      { $sort: { 'stix.id': 1, 'stix.modified': -1, 'workspace.edit_number': -1 } },
      {
        $group: {
          _id: versions === 'latest' ? '$stix.id' : { id: '$stix.id', modified: '$stix.modified' },
          document: { $first: '$$ROOT' },
        },
      },
      { $replaceRoot: { newRoot: '$document' } },
    ];
  }

  async retrieveAll(options) {
    try {
      // Build the query
      const query = {};

      // Build the query
      if (!options.includeRevoked) {
        query['stix.revoked'] = { $in: [null, false] };
      }
      if (!options.includeDeprecated) {
        query['stix.x_mitre_deprecated'] = { $in: [null, false] };
      }
      if (typeof options.state !== 'undefined') {
        if (Array.isArray(options.state)) {
          query['workspace.workflow.state'] = { $in: options.state };
        } else {
          query['workspace.workflow.state'] = options.state;
        }
      }
      if (typeof options.domain !== 'undefined') {
        if (Array.isArray(options.domain)) {
          query['stix.x_mitre_domains'] = { $in: options.domain };
        } else {
          query['stix.x_mitre_domains'] = options.domain;
        }
      }
      if (typeof options.platform !== 'undefined') {
        if (Array.isArray(options.platform)) {
          query['stix.x_mitre_platforms'] = { $in: options.platform };
        } else {
          query['stix.x_mitre_platforms'] = options.platform;
        }
      }
      if (typeof options.lastUpdatedBy !== 'undefined') {
        query['workspace.workflow.created_by_user_account'] = lastUpdatedByQueryHelper(
          options.lastUpdatedBy,
        );
      }

      // Build the aggregation
      // - Group the documents by stix.id, sorted by stix.modified
      // - Use the first document in each group (according to the value of stix.modified)
      // - Then apply query, skip and limit options
      const aggregation = [
        ...BaseRepository.libraryHeads(),
        { $sort: { 'stix.id': 1 } },
        { $match: query },
      ];

      if (typeof options.search !== 'undefined') {
        options.search = regexValidator.sanitizeRegex(options.search);
        const match = {
          $match: {
            $or: [
              { 'stix.name': { $regex: options.search, $options: 'i' } },
              { 'stix.description': { $regex: options.search, $options: 'i' } },
              { 'workspace.attack_id': { $regex: options.search, $options: 'i' } },
            ],
          },
        };
        aggregation.push(match);
      }

      // Get the total count of documents, pre-limit
      const totalCount = await this.model.aggregate(aggregation).count('totalCount').exec();

      if (options.offset) {
        aggregation.push({ $skip: options.offset });
      } else {
        aggregation.push({ $skip: 0 });
      }

      if (options.limit) {
        aggregation.push({ $limit: options.limit });
      }

      // Aggregation bypasses Mongoose toJSON/toObject transforms, so we
      // must strip internal fields explicitly via $project.
      aggregation.push({ $project: { _id: 0, __v: 0, __t: 0 } });

      // Retrieve the documents
      const documents = await this.model.aggregate(aggregation).exec();

      // Return data in the format previously given by $facet
      return [
        {
          totalCount: [{ totalCount: totalCount[0]?.totalCount || 0 }],
          documents: documents,
        },
      ];
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  // New specialized method for STIX bundle generation
  async retrieveAllByDomain(domain, options) {
    if (!domain) {
      throw new MissingParameterError('domain');
    }

    try {
      // This is critical because the bundle export functionality requires precise filtering
      const query = {
        'stix.x_mitre_domains': domain, // Domain filtering is mandatory here
      };

      // Bundle export requires these to be specifically filtered as null or false
      // while the generic method just applies the filter if the option is set
      if (!options.includeRevoked) {
        query['stix.revoked'] = { $in: [null, false] };
      }
      if (!options.includeDeprecated) {
        query['stix.x_mitre_deprecated'] = { $in: [null, false] };
      }

      if (typeof options.state !== 'undefined') {
        query['workspace.workflow.state'] = Array.isArray(options.state)
          ? { $in: options.state }
          : options.state;
      }

      // Order of operations is critical here for correct bundle generation
      const aggregation = [
        ...BaseRepository.libraryHeads(),
        // Final sort by STIX ID
        { $sort: { 'stix.id': 1 } },
        // Apply our domain-specific query
        { $match: query },
      ];

      // Aggregation bypasses Mongoose toJSON/toObject transforms, so we
      // must strip internal fields explicitly via $project.
      aggregation.push({ $project: { _id: 0, __v: 0, __t: 0 } });

      // Bundle export needs ALL matching documents, not a paginated subset
      const documents = await this.model.aggregate(aggregation).exec();

      // No pagination metadata needed, just the raw documents
      return documents;
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async retrieveOneById(stixId) {
    try {
      return await visibleHead(this.model, { 'stix.id': stixId }).exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async retrieveLatestByStixId(stixId) {
    try {
      return await visibleHead(this.model, { 'stix.id': stixId }).exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async hasOtherVersions(stixId, modified) {
    try {
      return Boolean(
        await this.model.exists({ 'stix.id': stixId, 'stix.modified': { $ne: modified } }).exec(),
      );
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  // Per-object editor history. Separate from mutable document lookups and sealed
  // exact reads: neither a historical pin nor a write may mean “visible head”.
  async retrieveVisibleRevisionHeadsLean(stixId, latestOnly = false) {
    if (typeof stixId !== 'string')
      throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
    try {
      const pipeline = [
        {
          $match: {
            'stix.id': stixId,
            'workspace.deleted': { $ne: true },
            'workspace.deleted_at': null,
          },
        },
        { $sort: { 'stix.modified': -1, 'workspace.edit_number': -1 } },
      ];
      if (latestOnly) pipeline.push({ $limit: 1 });
      else
        pipeline.push(
          { $group: { _id: '$stix.modified', doc: { $first: '$$ROOT' } } },
          { $sort: { _id: -1 } },
          { $replaceRoot: { newRoot: '$doc' } },
        );
      pipeline.push({ $project: { _id: 0, __v: 0, __t: 0 } });
      return await this.model.aggregate(pipeline).exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async retrieveAllById(stixId) {
    try {
      // .lean() bypasses Mongoose toJSON/toObject transforms, so .select()
      // is needed to exclude internal fields at the query level.
      return await this.model
        .find({ 'stix.id': stixId })
        .sort({ 'stix.modified': -1, 'workspace.edit_number': -1 })
        .select('-_id -__v -__t')
        .lean()
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Retrieve the latest version of an object by its ATT&CK ID (e.g., "T1234", "G0001").
   *
   * @param {string} attackId - The workspace ATT&CK ID to look up
   * @returns {Promise<Object|null>} The latest object version, or null if not found
   */
  async retrieveLatestByAttackId(attackId) {
    try {
      return await visibleHead(this.model, { 'workspace.attack_id': attackId }).exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async retrieveLatestByStixIdLean(stixId) {
    try {
      return await visibleHead(this.model, { 'stix.id': stixId })
        .select('-_id -__v -__t')
        .lean()
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  // Internal numbered-edit reads. Leave legacy pair-based callers (including release replay
  // and writes) alone until their selectors have been migrated. Never infer legacy edit 1.
  async retrieveExactEditLean(reference) {
    return this._readVisibleEditLean(exactEditFilter(reference));
  }

  async retrieveRevisionPageLean(reference, offset, limit, requireUnique) {
    const filter = revisionFilter(reference);
    // For a revision-only snapshot pin, even a hidden sibling makes guessing unsafe.
    // Read at most two documents in the same query; never count and then select separately.
    if (!requireUnique)
      Object.assign(filter, { 'workspace.deleted': { $ne: true }, 'workspace.deleted_at': null });
    const docs = await this.model
      .find(filter)
      .setOptions({ strictQuery: false })
      .sort({ 'workspace.edit_number': -1, _id: 1 })
      .skip(requireUnique ? 0 : offset)
      .limit(requireUnique ? 2 : limit + 1)
      .select('-_id -__v -__t')
      .lean()
      .exec();
    if (
      requireUnique &&
      (docs.length !== 1 || docs[0].workspace?.deleted || docs[0].workspace?.deleted_at)
    )
      return null;
    return { data: docs.slice(0, limit), next_offset: docs.length > limit ? offset + limit : null };
  }

  async retrieveRevisionHeadLean(reference) {
    return this._readVisibleEditLean({
      ...revisionFilter(reference),
      'workspace.edit_number': { $gte: 1 },
    });
  }

  async _readVisibleEditLean(filter) {
    try {
      // The application enables strictQuery. Keep these server-built predicates even on
      // base models that don't yet declare modified or edit_number; never accept raw filters.
      return await this.model
        .findOne({ ...filter, 'workspace.deleted': { $ne: true }, 'workspace.deleted_at': null })
        .setOptions({ strictQuery: false })
        .sort({ 'workspace.edit_number': -1 })
        .select('-_id -__v -__t')
        .lean()
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  // Internal callers need the Mongo identity, which public serialization strips.
  retrieveOneByVersionLean(stixId, modified) {
    return this.retrieveOneByVersion(stixId, modified, { lean: true });
  }

  async retrieveOneByVersion(stixId, modified, { lean = false } = {}) {
    try {
      const query = visibleHead(this.model, {
        'stix.id': stixId,
        'stix.modified': new Date(modified),
      });
      return await (lean ? query.lean() : query).exec();
    } catch (err) {
      if (err.name === 'CastError') {
        throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
      } else if (err.name === 'MongoServerError' && err.code === 11000) {
        throw new DuplicateIdError();
      }
      throw new DatabaseError(err);
    }
  }

  /**
   * Stream documents by their STIX ID and modified timestamp pairs
   * @param {Array<{object_ref: string, object_modified: string}>} xMitreContents - Array of x_mitre_contents elements
   * @yields {Object} Individual documents as they're retrieved
   * @throws {BadlyFormattedParameterError} If stixId format is invalid
   * @throws {DatabaseError} For other database errors
   */
  async *streamManyByIdAndModified(xMitreContents) {
    const BATCH_SIZE = 500; // Smaller batches for streaming

    for (let i = 0; i < xMitreContents.length; i += BATCH_SIZE) {
      const batch = xMitreContents.slice(i, i + BATCH_SIZE);
      const batchNum = Math.floor(i / BATCH_SIZE) + 1;
      const totalBatches = Math.ceil(xMitreContents.length / BATCH_SIZE);

      logger.debug(`[STREAM] Processing batch ${batchNum}/${totalBatches}`);

      // Stream documents from this batch
      yield* this._streamBatch(batch);
    }
  }

  async *_streamBatch(xMitreContents) {
    const startTime = Date.now();

    try {
      const conditions = revisionConditions(xMitreContents);

      // Use cursor for true streaming
      const cursor = this.model
        .find({ $or: conditions })
        .setOptions({ strictQuery: false })
        .select('-_id -__v -__t')
        .lean()
        .cursor();

      let count = 0;
      for (let doc = await cursor.next(); doc != null; doc = await cursor.next()) {
        yield doc;
        count++;
      }

      const queryTime = Date.now() - startTime;
      logger.debug(`[STREAM] Batch streamed ${count} documents in ${queryTime}ms`);
    } catch (err) {
      logger.error(err);
      if (err.name === 'CastError') {
        throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
      }
      throw new DatabaseError(err);
    }
  }

  /**
   * Retrieve multiple documents by their STIX ID and modified timestamp pairs
   * @param {Array<{stixId: string, object_modified: string}>} xMitreContents - Array of STIX ID and modified timestamp pairs
   * @returns {Promise<Array<Object>>} Array of matching documents
   * @throws {BadlyFormattedParameterError} If stixId format is invalid
   * @throws {DatabaseError} For other database errors
   */
  async findManyByIdAndModified(xMitreContents) {
    const BATCH_SIZE = 1000; // Tune based on testing

    // 1000 --> 5.71s
    // 2000 --> 5.43s
    // 5000 --> 5.84s

    if (xMitreContents.length <= BATCH_SIZE) {
      return this._retrieveBatch(xMitreContents);
    }

    // Process in batches SEQUENTIALLY to control memory usage
    const results = [];
    const totalBatches = Math.ceil(xMitreContents.length / BATCH_SIZE);

    logger.debug(`[PROFILE] Processing ${xMitreContents.length} items in ${totalBatches} batches`);

    for (let i = 0; i < xMitreContents.length; i += BATCH_SIZE) {
      const batch = xMitreContents.slice(i, i + BATCH_SIZE);
      const batchNum = Math.floor(i / BATCH_SIZE) + 1;

      logger.debug(`[PROFILE] Processing batch ${batchNum}/${totalBatches}`);
      const batchResults = await this._retrieveBatch(batch);
      results.push(...batchResults);

      // Force garbage collection hint between batches
      if (global.gc) {
        global.gc();
      }
    }

    return results;
  }

  async _retrieveBatch(xMitreContents) {
    const startTime = Date.now();

    try {
      const conditions = revisionConditions(xMitreContents);

      const documents = await this.model
        .find({ $or: conditions })
        .setOptions({ strictQuery: false })
        .select('-_id -__v -__t')
        .lean()
        .exec();

      const queryTime = Date.now() - startTime;
      logger.debug(
        `[PROFILE] Batch query completed in ${queryTime}ms for ${xMitreContents.length} items, returned ${documents.length} documents`,
      );

      return documents;
    } catch (err) {
      logger.error(err);
      if (err.name === 'CastError') {
        throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
      }
      throw new DatabaseError(err);
    }
  }

  createNewDocument(data) {
    return new this.model(data);
  }

  async saveDocument(document) {
    try {
      return await document.save();
    } catch (err) {
      if (err.name === 'MongoServerError' && err.code === 11000) {
        throw new DuplicateIdError({
          details: `Document with id '${document.stix.id}' already exists.`,
        });
      }
      throw new DatabaseError(err);
    }
  }

  async save(data) {
    try {
      const document = new this.model(data);
      return await document.save();
    } catch (err) {
      logger.error(`A database error occurred: ${err.message}`);
      if (err.name === 'MongoServerError' && err.code === 11000) {
        throw new DuplicateIdError({
          details: `Document with id '${data.stix.id}' already exists.`,
        });
      }
      throw new DatabaseError(err);
    }
  }

  /**
   * Bulk insert. Used by the STIX bundle import path to avoid one round-trip
   * per object.
   *
   * `ordered: false` keeps MongoDB inserting the remaining docs after an
   * individual failure. `throwOnValidationError: true` is critical: without
   * it, Mongoose's `insertMany` silently drops documents that fail schema
   * validation (e.g. a required field is missing) and reports success for
   * the remaining valid docs — leaving the caller unable to record per-object
   * import errors. With the flag, Mongoose throws a `MongooseBulkWriteError`
   * after attempting the valid docs, carrying both the validation errors and
   * the `results` array we use to map each failure back to its source index.
   *
   * Discriminator-aware: each child model's `insertMany` sets the correct
   * `__t` discriminator key automatically, so callers should invoke this on
   * the type-specific repository (not the AttackObject parent).
   *
   * @param {Array<Object>} dataArr - Array of plain objects to insert
   * @param {Object} [options]
   * @param {boolean} [options.ordered=false] - Stop on first error if true
   * @returns {Promise<{ inserted: Array, errors: Array<{ index, message, code }> }>}
   *   `errors[].index` is the index into the input `dataArr`; the caller can
   *   use it to recover the original document for error reporting.
   */
  async saveMany(dataArr, { ordered = false } = {}) {
    if (!Array.isArray(dataArr) || dataArr.length === 0) {
      return { inserted: [], errors: [] };
    }
    try {
      const inserted = await this.model.insertMany(dataArr, {
        ordered,
        throwOnValidationError: true,
      });
      return { inserted, errors: [] };
    } catch (err) {
      // MongooseBulkWriteError: one or more docs failed Mongoose schema
      // validation. `err.results` mirrors the input order — successfully
      // inserted entries are Mongoose documents (identifiable by `_id`),
      // while failures are the original input objects (no `_id`). Walking
      // the results in order, the k-th failure corresponds to
      // `err.validationErrors[k]` (Mongoose pre-sorts validationErrors by
      // source index).
      if (err?.name === 'MongooseBulkWriteError') {
        const errors = [];
        const inserted = [];
        const validationErrors = err.validationErrors || [];
        const results = err.results || [];
        let veIdx = 0;
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          if (r && r._id) {
            inserted.push(r);
          } else {
            const ve = validationErrors[veIdx++];
            errors.push({
              index: i,
              message: ve?.message ?? 'Mongoose validation error',
              code: ve?.name || 'ValidationError',
            });
          }
        }
        return { inserted, errors };
      }
      // MongoDB driver-side failure (e.g., duplicate-key race). Per-doc
      // errors are on `err.writeErrors`; successful inserts on
      // `err.insertedDocs`.
      if (err?.name === 'MongoBulkWriteError' || err?.writeErrors) {
        const errors = (err.writeErrors || []).map((we) => ({
          index: we.index ?? we.err?.index,
          message: we.errmsg || we.err?.errmsg || we.message,
          code: we.code || we.err?.code,
        }));
        return { inserted: err.insertedDocs || [], errors };
      }
      throw new DatabaseError(err);
    }
  }

  /**
   * Retrieve every version of every document whose `stix.id` is in `stixIds`.
   * Returns a Map keyed by stixId, value is an array of versions sorted
   * newest-first (matching `retrieveAllById`'s ordering).
   *
   * Used by the bundle-import path to pre-fetch all existing versions in one
   * query instead of N queries (one per imported object).
   *
   * @param {Array<string>} stixIds - List of STIX IDs to look up
   * @returns {Promise<Map<string, Array<Object>>>}
   */
  async retrieveAllByStixIds(stixIds) {
    if (!Array.isArray(stixIds) || stixIds.length === 0) {
      return new Map();
    }

    try {
      const documents = await this.model
        .find({ 'stix.id': { $in: stixIds } })
        .sort({ 'stix.modified': -1, 'workspace.edit_number': -1 })
        .select('-_id -__v -__t')
        .lean()
        .exec();

      const byStixId = new Map();
      for (const doc of documents) {
        const id = doc.stix.id;
        let arr = byStixId.get(id);
        if (!arr) {
          arr = [];
          byStixId.set(id, arr);
        }
        arr.push(doc);
      }
      return byStixId;
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async updateAndSave(document, data) {
    try {
      // TODO validate that document is valid mongoose object first
      _.merge(document, data);
      return await document.save();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async markRevisionsReviewed(entries) {
    if (!entries.length) return { matchedCount: 0 };
    // The generic AttackObject schema omits modified; strictQuery would strip
    // that predicate. Match BSON dates directly to preserve the exact revision.
    return this.model.collection.updateMany(
      {
        $or: entries.map(({ object_ref, object_modified, edit_number }) => ({
          'stix.id': object_ref,
          'stix.modified': new Date(object_modified),
          ...(edit_number === undefined ? {} : { 'workspace.edit_number': edit_number }),
        })),
        'workspace.workflow.state': { $ne: 'static' },
      },
      { $set: { 'workspace.workflow.state': 'reviewed' } },
    );
  }

  /**
   * Retrieve the workspace.release_tracks backrefs of one object revision.
   * Lean, minimal projection — used to refresh a create/update response
   * after domain-event listeners (member sync → backref reconciliation)
   * may have stamped backrefs onto the persisted document.
   *
   * @param {string} stixId - The STIX ID
   * @param {Date|string} stixModified - The revision's modified timestamp
   * @returns {Promise<Object[]|undefined>} The release_tracks entries, if any
   */
  async retrieveBackrefsByVersionLean(stixId, stixModified, editNumber) {
    try {
      const document = await this.model
        .findOne({
          'stix.id': stixId,
          'stix.modified': new Date(stixModified),
          'workspace.edit_number': editNumber ?? { $exists: false },
        })
        .setOptions({ strictQuery: false })
        .select('workspace.release_tracks')
        .lean()
        .exec();
      return document?.workspace?.release_tracks;
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Retrieve the revisions of an object that any release track pins in its
   * members tier. Lean, minimal projection — used to guard delete
   * operations (members-pinned revisions are released content and must not
   * be destroyed).
   *
   * @param {string} stixId - The STIX ID
   * @returns {Promise<Object[]>} Lean documents with stix.id, stix.modified, workspace.release_tracks
   */
  async retrieveMemberPinnedVersionsLean(stixId, modified) {
    try {
      return await this.model
        .find({
          'stix.id': stixId,
          'workspace.release_tracks.tier': 'members',
          ...(modified ? { 'stix.modified': new Date(modified) } : {}),
        })
        .setOptions({ strictQuery: false })
        .select('stix.id stix.modified workspace.release_tracks')
        .lean()
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Retrieve all documents carrying a workspace.release_tracks entry for the
   * given release track. Lean, minimal projection — used by release-track
   * backref reconciliation.
   *
   * @param {string} trackId - The release track ID
   * @returns {Promise<Object[]>} Lean documents with _id, stix.id, stix.modified, workspace.release_tracks
   */
  async retrieveReleaseTrackRefsLean(trackId) {
    try {
      return await this.model
        .find({ 'workspace.release_tracks.id': trackId })
        .select('_id stix.id stix.modified workspace.release_tracks')
        .lean()
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Return release-track IDs present in denormalized object backrefs.
   * An optional STIX ID bounds deletion retry cleanup to the affected object;
   * administrative full-scan repair omits it to include all stale backrefs.
   */
  async distinctReleaseTrackIds(stixId) {
    try {
      return await this.model
        .distinct('workspace.release_tracks.id', stixId ? { 'stix.id': stixId } : {})
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Resolve specific object revisions to their document _ids. Lean, minimal
   * projection — used by release-track backref reconciliation.
   *
   * @param {Array<{object_ref: string, object_modified: Date|string}>} versions
   * @returns {Promise<Object[]>} Lean documents with _id, stix.id, stix.modified
   */
  async retrieveVersionRefsLean(versions) {
    const BATCH_SIZE = 500;
    try {
      const results = [];
      for (let i = 0; i < versions.length; i += BATCH_SIZE) {
        const batch = versions.slice(i, i + BATCH_SIZE);
        const documents = await this.model
          .find({
            $or: batch.map((v) => ({
              'stix.id': v.object_ref,
              'stix.modified': new Date(v.object_modified),
              ...(v.edit_number === undefined ? {} : { 'workspace.edit_number': v.edit_number }),
            })),
          })
          .setOptions({ strictQuery: false }) // Preserve server-built exact edit predicates on base schemas.
          .select(
            '_id stix.id stix.modified workspace.edit_number workspace.deleted workspace.deleted_at',
          )
          .lean()
          .exec();
        results.push(...documents);
      }
      return results;
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  /**
   * Execute a set of bulk write operations, batched to bound memory usage.
   *
   * @param {Object[]} operations - MongoDB bulkWrite operations
   */
  async bulkWrite(operations) {
    const BATCH_SIZE = 500;
    try {
      for (let i = 0; i < operations.length; i += BATCH_SIZE) {
        await this.model.bulkWrite(operations.slice(i, i + BATCH_SIZE), { ordered: false });
      }
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async unsetField(documentId, fieldPath) {
    try {
      return await this.model.updateOne({ _id: documentId }, { $unset: { [fieldPath]: '' } });
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async findOneAndDelete(stixId, modified) {
    try {
      return await this.model
        .findOneAndDelete({ 'stix.id': stixId, 'stix.modified': modified })
        .exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }

  async deleteMany(stixId) {
    try {
      return await this.model.deleteMany({ 'stix.id': stixId }).exec();
    } catch (err) {
      throw new DatabaseError(err);
    }
  }
}

module.exports = BaseRepository;
