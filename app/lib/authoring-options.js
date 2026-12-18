'use strict';

// Called by the concrete controller after authentication and role checks.
// Never take an actor, operation ID, or retry scope from the submitted object.
module.exports = function authoringOptions(req) {
  return {
    userAccountId: req.user?.userAccountId,
    dryRun: req.query.dryRun === 'true' || req.query.dryRun === true,
    authoring: { key: req.headers?.['idempotency-key'] },
  };
};
