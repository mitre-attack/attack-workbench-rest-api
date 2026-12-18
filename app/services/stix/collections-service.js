'use strict';

const { BaseService } = require('../meta-classes');
const collectionRepository = require('../../repository/collections-repository');
const { Collection: CollectionType } = require('../../lib/types');
const graphWriteLock = require('../../lib/graph-write-lock');

const attackObjectsService = require('./attack-objects-service');

const {
  MissingParameterError,
  BadlyFormattedParameterError,
  InvalidQueryStringParameterError,
  ReleaseConflictError,
} = require('../../exceptions');

const contentKey = (id, modified) => `${id}:${new Date(modified).getTime()}`;

// STIX collection references have no edit number. Only a verified pre-cutover
// mapping can distinguish the original from later edits of the same revision.
function indexContents(objects) {
  const groups = new Map();
  for (const object of objects) {
    const key = contentKey(object.stix.id, object.stix.modified);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(object);
  }
  const selected = new Map();
  for (const [key, group] of groups) {
    const matches =
      group.length === 1
        ? group
        : group.filter(
            (object) =>
              object.workspace?.legacy_revision === true && object.workspace.edit_number === 1,
          );
    if (
      matches.length !== 1 ||
      matches[0].workspace?.edit_number > 1 ||
      matches[0].workspace?.deleted ||
      matches[0].workspace?.deleted_at
    ) {
      throw new ReleaseConflictError('Collection revision has no unique visible original', {
        object_ref: group[0].stix.id,
        object_modified: group[0].stix.modified,
      });
    }
    selected.set(key, matches[0]);
  }
  return selected;
}

class CollectionsService extends BaseService {
  /**
   * Get the full attack objects for a collection's x_mitre_contents
   * @param {Array<{object_ref: string, object_modified: string}>} xMitreContents - The x_mitre_contents array from a collection
   * @returns {Promise<Array<Object>>} Array of attack objects in the same order as objectList
   */
  async getContents(xMitreContents) {
    // Handle empty or undefined contents
    if (!xMitreContents || xMitreContents.length === 0) {
      return [];
    }

    const objects = await attackObjectsService.getBulkByIdAndModified(xMitreContents);

    // Create lookup map for ordering
    const objectMap = indexContents(objects);

    // Return in original order, filtering out missing objects
    return xMitreContents
      .map((ref) => objectMap.get(contentKey(ref.object_ref, ref.object_modified)))
      .filter(Boolean);
  }

  async retrieveById(stixId, options) {
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    let collections;
    if (options.versions === 'all') {
      collections = await this.repository.retrieveOneByIdLean(stixId);

      if (options.retrieveContents) {
        for (const collection of collections) {
          collection.contents = await this.getContents(collection.stix.x_mitre_contents);
        }
      }
    } else if (options.versions === 'latest') {
      const collection = await this.repository.retrieveLatestByStixId(stixId);

      if (collection) {
        // Convert mongoose document to plain object for consistency with versions=all
        // which uses .lean() and returns plain objects
        const collectionObj = collection.toObject ? collection.toObject() : collection;

        if (options.retrieveContents) {
          collectionObj.contents = await this.getContents(collectionObj.stix.x_mitre_contents);
        }

        collections = [collectionObj];
      } else {
        collections = [];
      }
    } else {
      throw new InvalidQueryStringParameterError({ parameterName: 'versions' });
    }

    return collections;
  }

  async retrieveVersionById(stixId, modified, options = {}) {
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!modified) {
      throw new MissingParameterError('modified');
    }

    const collection = await this.repository.retrieveOneByVersionLean(stixId, modified);

    if (!collection) {
      return null;
    }

    if (options.retrieveContents) {
      collection.contents = await this.getContents(collection.stix.x_mitre_contents);
    }

    await this.addCreatedByAndModifiedByIdentities(collection);
    return collection;
  }

  /**
   * Stream the full attack objects for a collection's x_mitre_contents
   * @param {Array<{object_ref: string, object_modified: string}>} xMitreContents - The x_mitre_contents array
   * @yields {Object} Attack objects in order with position metadata
   */
  async *streamContents(xMitreContents) {
    // Handle empty or undefined contents
    if (!xMitreContents || xMitreContents.length === 0) {
      return;
    }

    // Resolve bounded batches before yielding. Never stream an arbitrary sibling
    // before learning whether the same revision has more than one edit.
    const size = 500;
    for (let start = 0; start < xMitreContents.length; start += size) {
      const batch = xMitreContents.slice(start, start + size);
      const selected = indexContents(await attackObjectsService.getBulkByIdAndModified(batch));
      for (const [offset, ref] of batch.entries()) {
        const object = selected.get(contentKey(ref.object_ref, ref.object_modified));
        if (object) yield { position: start + offset, object };
      }
    }
  }

  /**
   * Stream a collection version with its contents
   * @param {string} stixId - The STIX ID
   * @param {string} modified - The modified timestamp
   * @param {Object} options - Options including retrieveContents
   * @returns {AsyncGenerator} Stream of collection data
   */
  async *streamVersionById(stixId, modified, options = {}) {
    console.log('[SERVICE DEBUG] streamVersionById called with:');
    console.log('[SERVICE DEBUG] stixId:', stixId);
    console.log('[SERVICE DEBUG] modified:', modified);
    console.log('[SERVICE DEBUG] options:', options);

    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!modified) {
      throw new MissingParameterError('modified');
    }

    console.log('[SERVICE DEBUG] Calling repository.retrieveOneByVersionLean...');
    const collection = await this.repository.retrieveOneByVersionLean(stixId, modified);
    console.log('[SERVICE DEBUG] Repository returned:', collection ? 'collection found' : 'null');

    if (!collection) {
      return;
    }

    await this.addCreatedByAndModifiedByIdentities(collection);

    if (!options.retrieveContents) {
      yield { type: 'collection', data: collection };
      return;
    }

    // First yield the collection metadata
    yield { type: 'collection', data: collection };

    // Then stream the contents
    const contentCount = collection.stix.x_mitre_contents?.length || 0;
    yield { type: 'contentCount', count: contentCount };

    // Stream contents with position info
    for await (const item of this.streamContents(collection.stix.x_mitre_contents)) {
      yield { type: 'content', ...item };
    }
  }

  async addObjectsToCollection(objectList, collectionID, collectionModified) {
    const insertionErrors = [];
    for (const attackObject of objectList) {
      try {
        await attackObjectsService.insertCollection(
          attackObject.object_ref,
          attackObject.object_modified,
          collectionID,
          collectionModified,
        );
      } catch (err) {
        insertionErrors.push(err);
      }
    }
    return insertionErrors;
  }

  async create(data, options = {}) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() => this.create(data, options));
    }
    const savedCollection = await super.create(data, options);

    let insertionErrors = [];
    if (options.addObjectsToCollection) {
      insertionErrors = await this.addObjectsToCollection(
        savedCollection.stix.x_mitre_contents,
        savedCollection.stix.id,
        savedCollection.stix.modified,
      );
    }

    return { savedCollection, insertionErrors };
  }

  // TODO get rid of direct calls to AttackObject model
  // TODO move query logic into CollectionsRepository::findWithContents
  async deleteAllContentsOfCollection(collection, stixId, modified) {
    for (const reference of collection.stix.x_mitre_contents) {
      const referenceObj = await attackObjectsService.retrieveOneByVersionLean(
        reference.object_ref,
        reference.object_modified,
      );

      if (!referenceObj) {
        continue;
      }

      const matchQuery = {
        'stix.id': { $ne: stixId },
        'stix.x_mitre_contents': {
          $elemMatch: {
            object_ref: reference.object_ref,
            object_modified: reference.object_modified,
          },
        },
      };

      if (modified) {
        delete matchQuery['stix.id'];
        matchQuery['$or'] = [
          { 'stix.id': { $ne: stixId } },
          { 'stix.modified': { $ne: modified } },
        ];
      }

      const matches = await this.repository.findWithContents(matchQuery, { lean: true });

      if (matches.length === 0) {
        // If this attack object is NOT in another collection, delete it
        await attackObjectsService.findByIdAndDelete(referenceObj._id);
      } else if (referenceObj.workspace?.collections) {
        // If this object IS in another collection, update the workspace.collections array
        const newCollectionsArr = referenceObj.workspace.collections.filter(
          (collectionElem) => collectionElem.collection_ref !== stixId,
        );
        await attackObjectsService.findByIdAndUpdate(referenceObj.id, {
          'workspace.collections': newCollectionsArr,
        });
      }
    }
  }

  async assertCollectionContentsCanBeDeleted(collection, stixId, modified) {
    for (const reference of collection.stix.x_mitre_contents || []) {
      const referenceObj = await attackObjectsService.retrieveOneByVersionLean(
        reference.object_ref,
        reference.object_modified,
      );
      if (!referenceObj) continue;

      const matchQuery = {
        'stix.id': { $ne: stixId },
        'stix.x_mitre_contents': {
          $elemMatch: {
            object_ref: reference.object_ref,
            object_modified: reference.object_modified,
          },
        },
      };
      if (modified) {
        delete matchQuery['stix.id'];
        matchQuery.$or = [{ 'stix.id': { $ne: stixId } }, { 'stix.modified': { $ne: modified } }];
      }

      const matches = await this.repository.findWithContents(matchQuery, { lean: true });
      if (matches.length === 0) {
        await BaseService.assertNotMemberPinned(referenceObj, 'deleted');
        await BaseService.assertNotGraphPinned(referenceObj, 'deleted');
      }
    }
  }

  async delete(stixId, deleteAllContents = false) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() => this.delete(stixId, deleteAllContents));
    }
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }
    BaseService.assertLegacyDeletion();

    const collections = await this.repository.retrieveOneByIdLean(stixId);
    if (!collections) {
      throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
    }

    for (const collection of collections) {
      await BaseService.assertNotMemberPinned(collection, 'deleted');
      await BaseService.assertNotGraphPinned(collection, 'deleted');
    }

    if (deleteAllContents) {
      for (const collection of collections) {
        await this.assertCollectionContentsCanBeDeleted(collection, stixId);
      }
      for (const collection of collections) {
        await this.deleteAllContentsOfCollection(collection, stixId);
      }
    }

    return await this.repository.deleteMany(stixId);
  }

  async deleteVersionById(stixId, modified, deleteAllContents = false) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() => this.deleteVersionById(stixId, modified, deleteAllContents));
    }
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!modified) {
      throw new MissingParameterError('modified');
    }
    BaseService.assertLegacyDeletion();

    const collection = await this.repository.retrieveOneByVersionLean(stixId, modified);

    if (!collection) {
      throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
    }

    await BaseService.assertNotMemberPinned(collection, 'deleted');
    await BaseService.assertNotGraphPinned(collection, 'deleted');

    if (deleteAllContents) {
      await this.assertCollectionContentsCanBeDeleted(collection, stixId, modified);
      await this.deleteAllContentsOfCollection(collection, stixId, modified);
    }

    return await this.repository.findOneAndDelete(stixId, modified);
  }

  async insertExport(stixId, modified, exportData) {
    const missingParams = [];
    if (!stixId) missingParams.push('stixId');
    if (!modified) missingParams.push('modified');
    if (!exportData) missingParams.push('exportData');

    if (missingParams.length > 0) {
      throw new MissingParameterError(missingParams.join(', '));
    }

    return await this.repository.insertExport(stixId, modified, exportData);
  }
}

module.exports = new CollectionsService(CollectionType, collectionRepository);
