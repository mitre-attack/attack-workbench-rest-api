'use strict';

const express = require('express');

const attackObjectsController = require('../controllers/attack-objects-controller');
const authn = require('../lib/authn-middleware');
const authz = require('../lib/authz-middleware');

const router = express.Router();

router
  .route('/attack-objects')
  .get(
    authn.authenticate,
    authz.requireRole(authz.visitorOrHigher, authz.readOnlyService),
    attackObjectsController.retrieveAll,
  );

router
  .route('/attack-objects/:stixId/deprecation-check')
  .get(
    authn.authenticate,
    authz.requireRole(authz.visitorOrHigher, authz.readOnlyService),
    attackObjectsController.deprecationCheck,
  );

router.get(
  '/attack-objects/:stixId/modified/:modified/edits',
  authn.authenticate,
  authz.requireRole(authz.visitorOrHigher, authz.readOnlyService),
  attackObjectsController.retrieveRevisionPage,
);

router.get(
  '/attack-objects/:stixId/modified/:modified/edits/:editNumber',
  authn.authenticate,
  authz.requireRole(authz.visitorOrHigher, authz.readOnlyService),
  attackObjectsController.retrieveExactEdit,
);

module.exports = router;
