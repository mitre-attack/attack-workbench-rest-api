'use strict';

const pair = { 'stix.id': 1, 'stix.modified': -1 };
const triple = { ...pair, 'workspace.edit_number': -1 };

// Key order matters. An index name alone is not evidence of uniqueness.
function matches(index, keys) {
  return JSON.stringify(index.key) === JSON.stringify(keys);
}

async function verifyNumberedIndexes(db) {
  for (const name of ['attackObjects', 'relationships']) {
    const indexes = await db.collection(name).listIndexes().toArray();
    if (indexes.some((index) => index.unique && matches(index, pair))) {
      throw new Error(`Legacy revision uniqueness still present on ${name}`);
    }
    const guarded = indexes.some(
      (index) =>
        matches(index, triple) &&
        index.unique === true &&
        !index.sparse &&
        !index.partialFilterExpression &&
        !index.buildUUID &&
        (!index.collation || index.collation.locale === 'simple'),
    );
    if (!guarded) throw new Error(`Missing full unique edit index on ${name}`);
  }
}

async function verifyStartupStorage(db, mode) {
  if (await db.collection('revisionStorageTransitions').findOne({ _id: 'numbered-v1-owner' })) {
    throw new Error('Offline transition already owned');
  }
  const transition = await db
    .collection('revisionStorageTransitions')
    .findOne({ _id: 'numbered-v1' });
  if (transition && transition.state !== 'ready') {
    throw new Error('Incomplete offline revision storage transition');
  }
  if (mode === 'numbered') {
    await verifyNumberedIndexes(db);
    // A unique triple still permits a missing number on each revision. Reject
    // a partially numbered restore, including hidden edits, before listening.
    for (const name of ['attackObjects', 'relationships']) {
      const invalid = await db.collection(name).findOne(
        {
          $nor: [
            ...(name === 'attackObjects'
              ? [{ 'stix.type': 'marking-definition', 'stix.modified': { $exists: false } }]
              : []),
            {
              $jsonSchema: {
                required: ['workspace'],
                properties: {
                  workspace: {
                    bsonType: 'object',
                    required: ['edit_number'],
                    properties: {
                      edit_number: {
                        bsonType: ['int', 'long', 'double'],
                        minimum: 1,
                        maximum: Number.MAX_SAFE_INTEGER,
                        multipleOf: 1,
                      },
                    },
                  },
                },
              },
            },
          ],
        },
        { projection: { _id: 1 } },
      );
      if (invalid) throw new Error(`Incomplete revision numbering on ${name}`);
    }
    return;
  }
  if (mode !== 'legacy') throw new Error('Unknown revision storage mode');
  if (transition) throw new Error('Refusing legacy startup with a numbered journal');
  for (const name of ['attackObjects', 'relationships']) {
    let indexes;
    try {
      indexes = await db.collection(name).listIndexes().toArray();
    } catch (error) {
      if (error.code === 26) continue; // Fresh install: namespace not created yet.
      throw error;
    }
    if (indexes.some((index) => index.unique && matches(index, triple))) {
      throw new Error(`Refusing legacy startup with a numbered edit index on ${name}`);
    }
    const collection = db.collection(name);
    const options = { projection: { _id: 1 } };
    if (
      await collection.findOne(
        {
          $or: [
            { 'workspace.edit_number': { $exists: true } },
            { 'workspace.legacy_revision': { $exists: true } },
          ],
        },
        options,
      )
    ) {
      throw new Error('Refusing legacy startup with numbered content on ' + name);
    }
    if (
      !indexes.some(
        (i) =>
          matches(i, pair) &&
          i.unique &&
          !i.sparse &&
          !i.partialFilterExpression &&
          !i.buildUUID &&
          (!i.collation || i.collation.locale === 'simple'),
      ) &&
      (await collection.findOne({}, options))
    ) {
      throw new Error('Missing full unique legacy pair guard on ' + name);
    }
  }
}

module.exports = { verifyNumberedIndexes, verifyStartupStorage, pair, triple, matches };
