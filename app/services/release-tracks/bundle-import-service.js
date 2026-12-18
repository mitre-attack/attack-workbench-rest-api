'use strict';

const CreationCause = require('../../lib/release-tracks/snapshot-creation-causes');

// =============================================================================
// Bundle Import Service
//
// Parses a STIX 2.1 bundle and creates a new release track from it.
//
// This is an independent implementation that does NOT depend on the legacy
// collection-bundles infrastructure. It will eventually supplant that system
// once it has been tested, validated, and shipped.
//
// The import process:
//   1. Extract collection metadata (if an x-mitre-collection object is present)
//   2. Sort non-collection objects by dependency order
//   3. Import each object into the database (skip duplicates)
//   4. Build member entries from all imported/existing objects
//   5. Create a new release track with those members
// =============================================================================

const types = require('../../lib/types');
const logger = require('../../lib/logger');
const snapshotService = require('./snapshot-service');
const primaryRevisionService = require('./primary-revision-service');
const { BadRequestError, DuplicateIdError, ReleaseConflictError } = require('../../exceptions');
const { isDeepStrictEqual } = require('node:util');

const pairKey = (ref) => JSON.stringify([ref.object_ref, new Date(ref.object_modified)]);

// Compare the wire representation, not BSON dates, property order or workspace
// metadata. Missing fields are not equivalent to invented defaults.
async function matchingSelection(service, ref, incoming) {
  const documents = await service.repository.findManyByIdAndModified([ref]);
  if (!documents.length) return null;
  const matches = documents.filter(
    ({ stix, workspace }) =>
      !workspace?.deleted &&
      !workspace?.deleted_at &&
      isDeepStrictEqual(JSON.parse(JSON.stringify(stix)), incoming),
  );
  if (matches.length !== 1)
    throw new ReleaseConflictError('Bundle content does not identify one visible stored edit', ref);
  const edit = matches[0].workspace?.edit_number;
  return edit === undefined ? ref : { ...ref, edit_number: edit };
}

// ---------------------------------------------------------------------------
// Service map — lazy-loaded to avoid circular dependency issues at startup.
//
// Maps STIX type prefixes to STIX services so we can call
// `service.create(data, { import: true })` for each object.
// ---------------------------------------------------------------------------

let _serviceMap = null;

function getServiceMap() {
  if (_serviceMap) return _serviceMap;

  _serviceMap = {
    [types.Technique]: require('../stix/techniques-service'),
    [types.Tactic]: require('../stix/tactics-service'),
    [types.Group]: require('../stix/groups-service'),
    [types.Campaign]: require('../stix/campaigns-service'),
    [types.Mitigation]: require('../stix/mitigations-service'),
    [types.Matrix]: require('../stix/matrices-service'),
    [types.Relationship]: require('../stix/relationships-service'),
    [types.MarkingDefinition]: require('../stix/marking-definitions-service'),
    [types.Identity]: require('../stix/identities-service'),
    [types.Note]: require('../../services/system/notes-service'),
    [types.DataSource]: require('../stix/data-sources-service'),
    [types.DataComponent]: require('../stix/data-components-service'),
    [types.Asset]: require('../stix/assets-service'),
    [types.Analytic]: require('../stix/analytics-service'),
    [types.DetectionStrategy]: require('../stix/detection-strategies-service'),
  };

  // Software types share a single service
  const softwareService = require('../stix/software-service');
  _serviceMap[types.Malware] = softwareService;
  _serviceMap[types.Tool] = softwareService;

  return _serviceMap;
}

// ---------------------------------------------------------------------------
// Dependency sort order — ensures referenced objects are created before
// objects that reference them. Same ordering as import-bundle.js.
// ---------------------------------------------------------------------------

const TYPE_SORT_ORDER = {
  [types.MarkingDefinition]: 0,
  [types.Identity]: 1,
  [types.DataSource]: 2,
  [types.DataComponent]: 3,
  [types.Analytic]: 4,
  [types.DetectionStrategy]: 5,
  [types.Technique]: 6,
  [types.Tactic]: 7,
  [types.Mitigation]: 8,
  [types.Group]: 9,
  [types.Campaign]: 10,
  [types.Malware]: 11,
  [types.Tool]: 12,
  [types.Asset]: 13,
  [types.Matrix]: 14,
  [types.Relationship]: 15,
  [types.Note]: 16,
};

function getTypeSortOrder(stixType) {
  return TYPE_SORT_ORDER[stixType] ?? 99;
}

// =============================================================================
// Internal helpers
// =============================================================================

/**
 * Extract the x-mitre-collection object from the bundle (if present).
 * Returns `{ collectionObj, otherObjects }`.
 */
function extractCollectionObject(objects) {
  let collectionObj = null;
  const otherObjects = [];

  for (const obj of objects) {
    if (obj.type === 'x-mitre-collection') {
      // Take the first collection object; ignore duplicates
      if (!collectionObj) {
        collectionObj = obj;
      } else {
        logger.warn('BundleImportService: Multiple x-mitre-collection objects found; using first');
      }
    } else {
      otherObjects.push(obj);
    }
  }

  return { collectionObj, otherObjects };
}

/**
 * Sort objects by dependency order for safe sequential import.
 */
function sortByDependencyOrder(objects) {
  return [...objects].sort((a, b) => getTypeSortOrder(a.type) - getTypeSortOrder(b.type));
}

/**
 * Import a single STIX object into the database, skipping if it already exists.
 *
 * @param {Object} stixObj - A raw STIX object from the bundle
 * @param {Object} serviceMap - Type → service mapping
 * @returns {Promise<{imported: boolean, ref: {object_ref: string, object_modified: string}}>}
 */
async function importObject(stixObj, serviceMap, userId) {
  const service = serviceMap[stixObj.type];
  if (!service) {
    throw new BadRequestError({
      message: 'Bundle contains an unsupported primary object type',
      details: {
        object_ref: stixObj.id,
        type: stixObj.type,
      },
    });
  }

  // Validate required fields
  if (!stixObj.id || !stixObj.modified) {
    throw new BadRequestError({
      message: 'Bundle primary object is missing an exact revision identifier',
      details: {
        object_ref: stixObj.id,
        type: stixObj.type,
      },
    });
  }

  const ref = {
    object_ref: stixObj.id,
    object_modified: stixObj.modified,
  };

  const incoming = JSON.parse(JSON.stringify(stixObj));
  const selection = await matchingSelection(service, ref, incoming);
  if (selection) return { imported: false, ref: selection };

  // Create the object
  try {
    const data = {
      stix: stixObj,
      workspace: {},
    };

    const created = await service.create(data, { import: true, userAccountId: userId });
    const edit = created.workspace?.edit_number;
    if (edit !== undefined) ref.edit_number = edit;
    return { imported: true, ref };
  } catch (err) {
    if (err instanceof DuplicateIdError || err.name === 'DuplicateIdError') {
      const raced = await matchingSelection(service, ref, incoming);
      if (raced) return { imported: false, ref: raced };
      throw err;
    }

    // A track must never retain a primary reference whose object failed to
    // import. Previously this path logged the failure and returned the ref.
    logger.error(`BundleImportService: Failed to import "${stixObj.id}":`, err);
    throw new BadRequestError({
      message: 'Failed to import a bundle primary object',
      details: {
        object_ref: stixObj.id,
        object_modified: stixObj.modified,
        type: stixObj.type,
      },
      cause: err,
    });
  }
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Create a new release track from a STIX bundle.
 *
 * The bundle is parsed, its objects are imported into the database (skipping
 * duplicates), and a new standard release track is created with the imported
 * objects as members.
 *
 * If the bundle contains an `x-mitre-collection` object, its `name` and
 * `description` are used as track metadata, and its `x_mitre_contents` (if
 * present) is used as the authoritative member list.
 *
 * @param {Object} bundleData - Validated bundle: { type: 'bundle', id, objects }
 * @returns {Promise<Object>} The created track's initial snapshot
 */
exports.createTrackFromBundle = async function createTrackFromBundle(bundleData, userId) {
  if (!bundleData || !Array.isArray(bundleData.objects) || bundleData.objects.length === 0) {
    throw new BadRequestError({
      message: 'Invalid bundle: must contain at least one object',
    });
  }

  logger.verbose(
    `BundleImportService: Processing bundle "${bundleData.id}" with ${bundleData.objects.length} object(s)`,
  );

  // ------------------------------------------------------------------
  // Step 1: Extract collection metadata
  // ------------------------------------------------------------------

  const { collectionObj, otherObjects } = extractCollectionObject(bundleData.objects);

  const trackName = collectionObj?.name || 'Imported Track';
  const trackDescription = collectionObj?.description || `Imported from bundle ${bundleData.id}`;

  // ------------------------------------------------------------------
  // Step 2: Sort and import objects
  // ------------------------------------------------------------------

  const sorted = sortByDependencyOrder(otherObjects);
  const serviceMap = getServiceMap();

  const importedRefs = [];
  let importedCount = 0;
  let skippedCount = 0;

  for (const stixObj of sorted) {
    const { imported, ref } = await importObject(stixObj, serviceMap, userId);
    if (ref) {
      importedRefs.push(ref);
    }
    if (imported) importedCount++;
    else if (ref) skippedCount++;
  }

  // ------------------------------------------------------------------
  // Step 3: Determine member entries
  // ------------------------------------------------------------------

  let memberEntries;

  if (
    collectionObj &&
    Array.isArray(collectionObj.x_mitre_contents) &&
    collectionObj.x_mitre_contents.length > 0
  ) {
    // Use the collection's x_mitre_contents as the authoritative member list
    const selections = new Map();
    for (const ref of importedRefs) {
      const key = pairKey(ref);
      if (selections.has(key) && selections.get(key).edit_number !== ref.edit_number) {
        throw new ReleaseConflictError('Collection lists an ambiguous bundle revision', ref);
      }
      selections.set(key, ref);
    }
    memberEntries = collectionObj.x_mitre_contents.map(
      (entry) =>
        selections.get(pairKey(entry)) ?? {
          object_ref: entry.object_ref,
          object_modified: entry.object_modified,
        },
    );
    logger.verbose(
      `BundleImportService: Using collection x_mitre_contents (${memberEntries.length} entries)`,
    );
  } else {
    // Fall back to using all imported object refs
    memberEntries = importedRefs;
    logger.verbose(
      `BundleImportService: Using imported objects as members (${memberEntries.length} entries)`,
    );
  }

  // Validate the authoritative member list before creating the dynamic track
  // collection or registry entry. Successfully imported standalone objects
  // remain available if a later primary is invalid, but no partial track is
  // persisted.
  memberEntries = (await primaryRevisionService.assertRequestEntries(memberEntries)).entries;

  // ------------------------------------------------------------------
  // Step 4: Create the release track
  // ------------------------------------------------------------------

  const snapshot = await snapshotService.createTrack(
    {
      name: trackName,
      description: trackDescription,
      type: 'standard',
      userAccountId: userId,
    },
    { creationCause: CreationCause.BundleImported, userAccountId: userId },
  );

  // Add members by cloning the initial (empty) snapshot with the member entries
  if (memberEntries.length > 0) {
    const finalSnapshot = await snapshotService.cloneSnapshot(
      snapshot.id,
      snapshot,
      {
        members: memberEntries,
      },
      { creationCause: CreationCause.BundleImported, userAccountId: userId },
    );

    logger.verbose(
      `BundleImportService: Created track "${trackName}" (${snapshot.id}) ` +
        `with ${memberEntries.length} member(s) ` +
        `(${importedCount} imported, ${skippedCount} already existed)`,
    );

    return finalSnapshot;
  }

  logger.verbose(
    `BundleImportService: Created track "${trackName}" (${snapshot.id}) with 0 members`,
  );

  return snapshot;
};
