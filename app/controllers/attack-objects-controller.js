'use strict';

const attackObjectsService = require('../services/stix/attack-objects-service');
const logger = require('../lib/logger');
const {
  exactEditReferenceSchema,
  revisionReferenceSchema,
} = require('../lib/exact-edit-reference');

exports.retrieveAll = async function (req, res) {
  const options = {
    attackId: req.query.attackId,
    offset: req.query.offset || 0,
    limit: req.query.limit || 0,
    state: req.query.state,
    includeRevoked: req.query.includeRevoked,
    includeDeprecated: req.query.includeDeprecated,
    search: req.query.search,
    lastUpdatedBy: req.query.lastUpdatedBy,
    includePagination: req.query.includePagination,
    versions: req.query.versions,
  };

  try {
    const results = await attackObjectsService.retrieveAll(options);

    if (options.includePagination) {
      logger.debug(
        `Success: Retrieved ${results.data.length} of ${results.pagination.total} total ATT&CK object(s)`,
      );
    } else {
      logger.debug(`Success: Retrieved ${results.length} ATT&CK object(s)`);
    }

    return res.status(200).send(results);
  } catch (err) {
    logger.error('Failed with error: ' + err);
    return res.status(500).send('Unable to get ATT&CK objects. Server error.');
  }
};

exports.deprecationCheck = async function (req, res, next) {
  try {
    return res.status(200).send(await attackObjectsService.deprecationCheck(req.params.stixId));
  } catch (error) {
    return next(error);
  }
};

exports.retrieveRevisionPage = async function (req, res, next) {
  const reference = revisionReferenceSchema.safeParse({
    object_ref: req.params.stixId,
    object_modified: req.params.modified,
  });
  const offset = Number(req.query.offset ?? 0);
  const limit = Number(req.query.limit ?? 20);
  if (
    !reference.success ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    return res.status(400).send('Invalid revision or page.');
  try {
    const result = await attackObjectsService.retrieveRevisionPage(
      reference.data,
      offset,
      limit,
      String(req.query.requireUnique) === 'true',
    );
    return result ? res.json(result) : res.status(404).send('No unambiguous visible revision.');
  } catch (error) {
    return next(error);
  }
};

exports.retrieveExactEdit = async function (req, res, next) {
  const { stixId, modified, editNumber } = req.params;
  const result = exactEditReferenceSchema.safeParse({
    object_ref: stixId,
    object_modified: modified,
    edit_number: /^[1-9]\d*$/.test(editNumber) ? Number(editNumber) : NaN,
  });
  if (!result.success) return res.status(400).send('Invalid exact edit reference.');
  try {
    const document = await attackObjectsService.retrieveExactEdit(
      result.data,
      String(req.query.includeProtection) === 'true',
    );
    if (!document) return res.status(404).send('Edit not found.');
    return res.status(200).json(document);
  } catch (error) {
    return next(error);
  }
};
