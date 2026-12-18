'use strict';

const uuid = require('uuid');
const _ = require('lodash');
const logger = require('../../lib/logger');
const config = require('../../config/config');
const attackIdGenerator = require('../../lib/attack-id-generator');
const {
  buildAttackExternalReference,
  createAttackExternalReference,
  findAttackExternalReference,
} = require('../../lib/external-reference-builder');
const {
  DatabaseError,
  IdentityServiceError,
  MissingParameterError,
  InvalidQueryStringParameterError,
  InvalidTypeError,
  OrganizationIdentityNotSetError,
  //InvalidPostOperationError,
  ValidationError,
  BadRequestError,
  NotFoundError,
  AlreadyRevokedError,
  SelfRevocationError,
  MemberPinnedRevisionError,
  SnapshotGraphPinnedRevisionError,
  ImmutableStixRevisionError,
  ReleaseConflictError,
} = require('../../exceptions');
const { getSchema } = require('../../lib/validation-schemas');
const { deepFreezeStix } = require('../../lib/import-safety');
const ServiceWithHooks = require('./hooks.service');
const WorkflowResult = require('../../lib/workflow-result');

const numberedAuthoring = require('../stix/numbered-authoring');
const graphWriteLock = require('../../lib/graph-write-lock');
const lifecycle = require('../stix/lifecycle-service');
const EventBus = require('../../lib/event-bus');
const Events = require('../../lib/event-constants');
// Import required repositories
const systemConfigurationRepository = require('../../repository/system-configurations-repository');
const identitiesRepository = require('../../repository/identities-repository');
const userAccountsService = require('../system/user-accounts-service');

class BaseService extends ServiceWithHooks {
  constructor(type, repository) {
    super();
    this.type = type;
    this.repository = repository;

    // Initialize caches for identity lookups
    this.identityCache = new Map();
    this.userAccountCache = new Map();
    if (type) this.registerLifecycleType(type);
  }

  registerLifecycleType(type) {
    EventBus.on(`${type}::lifecycle-create-requested`, ({ data, options }) =>
      this.create(data, options),
    );
    EventBus.on(`${type}::lifecycle-cache-requested`, async ({ stixId, embeddedRelationships }) => {
      const document = await this.repository.retrieveLatestByStixId(stixId);
      if (!document) throw new NotFoundError({ stix_id: stixId });
      document.workspace = document.workspace || {};
      document.workspace.embedded_relationships = embeddedRelationships;
      await this.repository.saveDocument(document);
    });
  }

  // ============================
  // Pagination and Utility Methods
  // ============================

  static paginate(options, results) {
    if (options.includePagination) {
      let derivedTotalCount = 0;
      if (results[0].totalCount && results[0].totalCount.length > 0) {
        derivedTotalCount = results[0].totalCount[0].totalCount;
      }
      return {
        pagination: {
          total: derivedTotalCount,
          offset: options.offset,
          limit: options.limit,
        },
        data: results[0].documents,
      };
    } else {
      return results[0].documents;
    }
  }

  // ============================
  // System Configuration Methods
  // ============================

  async retrieveOrganizationIdentityRef() {
    const systemConfig = await systemConfigurationRepository.retrieveOne();

    if (systemConfig && systemConfig.organization_identity_ref) {
      return systemConfig.organization_identity_ref;
    } else {
      throw new OrganizationIdentityNotSetError();
    }
  }

  /**
   * Whether create() should stamp brand-new objects' created_by_ref and each
   * authoring revision's x_mitre_modified_by_ref with the active organization identity.
   *
   * Most ATT&CK objects are attributed to an organization identity. Identity
   * objects themselves opt out so first-time setup can create the placeholder
   * organization identity before a system configuration exists.
   */
  shouldSetOrganizationIdentityRefs() {
    return true;
  }

  async setDefaultMarkingDefinitionsForObject(attackObject) {
    const systemConfig = await systemConfigurationRepository.retrieveOne({ lean: true });
    if (!systemConfig) return;

    const defaultMarkingDefinitions = systemConfig.default_marking_definitions || [];

    if (attackObject.stix.object_marking_refs) {
      attackObject.stix.object_marking_refs = attackObject.stix.object_marking_refs.concat(
        defaultMarkingDefinitions.filter((e) => !attackObject.stix.object_marking_refs.includes(e)),
      );
    } else {
      attackObject.stix.object_marking_refs = defaultMarkingDefinitions;
    }
  }

  // ============================
  // Identity Management Methods
  // ============================

  async addCreatedByAndModifiedByIdentitiesToAll(attackObjects) {
    for (const attackObject of attackObjects) {
      await this.addCreatedByAndModifiedByIdentities(attackObject);
    }
  }

  async addCreatedByAndModifiedByIdentities(attackObject) {
    if (attackObject?.stix?.created_by_ref) {
      await this.addCreatedByIdentity(attackObject);
    }

    if (attackObject?.stix?.x_mitre_modified_by_ref) {
      await this.addModifiedByIdentity(attackObject);
    }

    if (attackObject?.workspace?.workflow?.created_by_user_account) {
      await this.addCreatedByUserAccountWithCache(attackObject);
    }
  }

  async addCreatedByIdentity(attackObject) {
    if (this.identityCache.has(attackObject.stix.created_by_ref)) {
      attackObject.created_by_identity = this.identityCache.get(attackObject.stix.created_by_ref);
      return;
    }

    if (!attackObject.created_by_identity) {
      try {
        const identityObject = await identitiesRepository.retrieveLatestByStixIdLean(
          attackObject.stix.created_by_ref,
        );
        attackObject.created_by_identity = identityObject;
        this.identityCache.set(attackObject.stix.created_by_ref, identityObject);
      } catch (err) {
        // Ignore lookup errors
        logger.warn(err.message);
      }
    }
  }

  async addModifiedByIdentity(attackObject) {
    if (this.identityCache.has(attackObject.stix.x_mitre_modified_by_ref)) {
      attackObject.modified_by_identity = this.identityCache.get(
        attackObject.stix.x_mitre_modified_by_ref,
      );
      return;
    }

    if (!attackObject.modified_by_identity) {
      try {
        const identityObject = await identitiesRepository.retrieveLatestByStixIdLean(
          attackObject.stix.x_mitre_modified_by_ref,
        );
        attackObject.modified_by_identity = identityObject;
        this.identityCache.set(attackObject.stix.x_mitre_modified_by_ref, identityObject);
      } catch (err) {
        // Ignore lookup errors
        logger.warn(err.message);
      }
    }
  }

  async addCreatedByUserAccountWithCache(attackObject) {
    const userAccountRef = attackObject?.workspace?.workflow?.created_by_user_account;
    if (!userAccountRef) return;

    if (this.userAccountCache.has(userAccountRef)) {
      attackObject.created_by_user_account = this.userAccountCache.get(userAccountRef);
      return;
    }

    if (!attackObject.created_by_user_account) {
      await userAccountsService.addCreatedByUserAccount(attackObject);
      this.userAccountCache.set(userAccountRef, attackObject.created_by_user_account);
    }
  }

  // ============================
  // CRUD Operations
  // ============================

  async retrieveAll(options) {
    let results;
    try {
      results = await this.repository.retrieveAll(options);
    } catch (err) {
      throw new DatabaseError(err);
    }

    try {
      await this.addCreatedByAndModifiedByIdentitiesToAll(results[0].documents);
    } catch (err) {
      throw new IdentityServiceError({
        details: err.message,
        cause: err,
      });
    }
    return BaseService.paginate(options, results);
  }

  async retrieveById(stixId, options) {
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (options.versions === 'all') {
      const documents = await this.repository.retrieveVisibleRevisionHeadsLean(stixId);

      try {
        await this.addCreatedByAndModifiedByIdentitiesToAll(documents);
      } catch (err) {
        throw new IdentityServiceError({
          details: err.message,
          cause: err,
        });
      }
      return documents;
    } else if (options.versions === 'latest') {
      const [document] = await this.repository.retrieveVisibleRevisionHeadsLean(stixId, true);

      if (document) {
        try {
          await this.addCreatedByAndModifiedByIdentities(document);
        } catch (err) {
          throw new IdentityServiceError({
            details: err.message,
            cause: err,
          });
        }
        return [document];
      } else {
        return [];
      }
    } else {
      throw new InvalidQueryStringParameterError({ parameterName: 'versions' });
    }
  }

  async retrieveVersionById(stixId, modified) {
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!modified) {
      throw new MissingParameterError('modified');
    }

    const document = await this.repository.retrieveOneByVersion(stixId, modified);
    return this._withReadIdentities(document);
  }

  // Numbered reads are explicit. Never retry a miss through the legacy pair selector.
  async retrieveExactEdit(reference, includeProtection = false) {
    const doc = await this._withReadIdentities(
      await this.repository.retrieveExactEditLean(reference),
    );
    if (!doc || !includeProtection) return doc;
    const pins = await this.repository.retrieveMemberPinnedVersionsLean(
      reference.object_ref,
      reference.object_modified,
    );
    try {
      await BaseService.assertNotMemberPinned(
        {
          stix: doc.stix,
          workspace: { release_tracks: pins.flatMap((p) => p.workspace.release_tracks) },
        },
        'edited',
      );
      await BaseService.assertNotGraphPinned(doc, 'edited');
      doc.revision_protected = false;
    } catch (error) {
      if (
        !(
          error instanceof MemberPinnedRevisionError ||
          error instanceof SnapshotGraphPinnedRevisionError
        )
      )
        throw error;
      doc.revision_protected = true;
    }
    return doc;
  }

  async retrieveRevisionHead(reference) {
    return this._withReadIdentities(await this.repository.retrieveRevisionHeadLean(reference));
  }

  async _withReadIdentities(document) {
    if (!document) return null;
    try {
      await this.addCreatedByAndModifiedByIdentities(document);
    } catch (err) {
      throw new IdentityServiceError({ details: err.message, cause: err });
    }
    return document;
  }

  /**
   * Stream multiple attack objects by their version identifiers
   * @param {Array<{object_ref: string, object_modified: string}>} xMitreContents - Array of x_mitre_contents elements
   * @yields {Object} Attack objects with identities populated
   */
  async *streamBulkByIdAndModified(xMitreContents) {
    if (!xMitreContents || !Array.isArray(xMitreContents) || xMitreContents.length === 0) {
      return;
    }

    // Process identities in small batches as we stream
    const identityBatch = [];
    const IDENTITY_BATCH_SIZE = 50;

    for await (const doc of this.repository.streamManyByIdAndModified(xMitreContents)) {
      identityBatch.push(doc);

      // Process identities when batch is full
      if (identityBatch.length >= IDENTITY_BATCH_SIZE) {
        await Promise.all(identityBatch.map((d) => this.addCreatedByAndModifiedByIdentities(d)));

        // Yield processed documents
        for (const processedDoc of identityBatch) {
          yield processedDoc;
        }

        // Clear the batch
        identityBatch.length = 0;
      }
    }

    // Process remaining documents
    if (identityBatch.length > 0) {
      await Promise.all(identityBatch.map((d) => this.addCreatedByAndModifiedByIdentities(d)));

      for (const processedDoc of identityBatch) {
        yield processedDoc;
      }
    }
  }

  /**
   * Retrieve multiple attack objects by their version identifiers
   * @param {Array<{object_ref: string, object_modified: string}>} xMitreContents - Array of x_mitre_contents elements
   * @returns {Promise<Array<Object>>} Array of attack objects with identities populated
   */
  async getBulkByIdAndModified(xMitreContents) {
    if (!xMitreContents || !Array.isArray(xMitreContents) || xMitreContents.length === 0) {
      return [];
    }
    const documents = await this.repository.findManyByIdAndModified(xMitreContents);

    // Process identities in parallel
    await Promise.all(documents.map((doc) => this.addCreatedByAndModifiedByIdentities(doc)));

    return documents;
  }

  /**
   * Fields that are always server-controlled, regardless of STIX type or operation.
   * Declared as a static class property for discoverability and future expansion.
   *
   * Note: Fields like `created_by_ref`, `x_mitre_modified_by_ref`, and `object_marking_refs`
   * are intentionally NOT here — they are only server-controlled in certain contexts
   * (e.g., authoring revisions, specific STIX types) or use merge semantics (marking definitions).
   * Their handling remains in the existing composition logic of create() and updateFull().
   *
   * Existing-object created timestamps are preserved during create() composition.
   */
  static ALWAYS_STRIPPED_STIX_FIELDS = ['x_mitre_attack_spec_version', 'revoked'];

  /**
   * Silently strips universally server-controlled fields from client input.
   *
   * The API is idempotent with respect to these fields: clients can send them
   * and they'll be ignored. The server always composes the correct values during
   * the subsequent composition and set-server-controlled-fields pipeline stages.
   *
   * @param {Object} data - The incoming request data ({ stix, workspace })
   * @param {Object} [options] - Options
   * @param {boolean} [options.preserveAttackId] - If true, preserve workspace.attack_id
   *   and ATT&CK external references (plumbing for future admin override scenarios)
   */
  static stripServerControlledFields(data, options = {}) {
    const stix = data.stix;
    if (!stix) return;

    // Strip universally server-controlled STIX fields
    for (const field of BaseService.ALWAYS_STRIPPED_STIX_FIELDS) {
      delete stix[field];
    }

    // Strip workspace.validation — server-controlled; recomputed on every
    // create/update so a stale entry from a prior GET cannot ride along.
    // Strip workspace.release_tracks — server-controlled; maintained by
    // release-track backref reconciliation, and pinned to specific revisions,
    // so a copy from a prior GET must not ride along onto a new version.
    // Strip workspace.relationship_endpoints — relationship services resolve
    // these exact endpoint pins from authoritative object revisions.
    if (data.workspace) {
      delete data.workspace.edit_number;
      delete data.workspace.provenance;
      delete data.workspace.legacy_revision;
      delete data.workspace.validation;
      delete data.workspace.release_tracks;
      delete data.workspace.relationship_endpoints;
    }

    if (!options.preserveAttackId) {
      // Strip workspace.attack_id — server generates/carries forward
      if (data.workspace) {
        delete data.workspace.attack_id;
      }

      // Filter ATT&CK source refs from external_references; preserve user-provided refs.
      // The server will generate the correct ATT&CK ref and prepend it at index 0.
      if (stix.external_references) {
        stix.external_references = stix.external_references.filter(
          (ref) => !config.attackSourceNames.includes(ref.source_name),
        );
      }
    }
  }

  /**
   * Recursively removes properties whose value is an empty string from an object.
   * This prevents clients from persisting meaningless empty-string values.
   *
   * @param {Object} obj - Any plain object (stix, workspace, nested sub-objects)
   */
  static stripEmptyStrings(obj) {
    if (!obj || typeof obj !== 'object') return;

    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (val === '') {
        delete obj[key];
      } else if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
        BaseService.stripEmptyStrings(val);
      }
    }
  }

  /**
   * Coerces any STIX date fields that are JavaScript Date objects into ISO-8601 strings.
   *
   * Mongoose schemas define timestamp fields (created, modified, start_time, stop_time)
   * as `{ type: Date }`, so documents retrieved from MongoDB carry JS Date objects.
   * The ADM validation layer (Zod) expects RFC3339 strings.  This method bridges that
   * gap so that data originating from the repository can safely pass through create()
   * without manual per-call-site coercion.
   *
   * @param {Object} data - The request data ({ stix, workspace })
   */
  static normalizeDateFields(data) {
    const stix = data.stix;
    if (!stix) return;

    const dateFields = ['created', 'modified', 'start_time', 'stop_time'];
    for (const field of dateFields) {
      if (stix[field] instanceof Date) {
        stix[field] = stix[field].toISOString();
      }
    }
  }

  /**
   * Validates the fully-composed STIX object against the ADM schema.
   *
   * This runs AFTER all server-controlled fields have been populated (external_references,
   * x_mitre_attack_spec_version, created_by_ref, etc.) and BEFORE the repository save.
   * Validation errors that match a stored bypass rule are filtered out.
   *
   * @param {Object} data - The composed request data ({ stix, workspace })
   * @param {Object} [options] - Validation options
   * @param {Array} [options.bypassRules] - Preloaded rules for batch validation
   * @returns {Promise<{ errors: Array, warnings: Array }>} Validation results
   */
  async validateComposedObject(data, { bypassRules } = {}) {
    const empty = { errors: [], warnings: [] };
    if (!config.validateRequests.withAttackDataModel) return empty;

    const stixType = data.stix?.type;
    const status = data.workspace?.workflow?.state || 'reviewed';

    const schema = getSchema(stixType, status);
    if (!schema) return empty;

    const result = schema.safeParse(data.stix);
    if (result.success) return empty;

    // Convert Zod issues to error objects
    const allErrors = result.error.issues.map((issue) => ({
      message: `${issue.path.join('.')} is ${issue.message}`,
      path: issue.path,
      code: issue.code,
      input: issue.input,
    }));

    // Filter out bypassed errors via the event bus
    const EventBus = require('../../lib/event-bus');
    const Events = require('../../lib/event-constants');
    const results = await EventBus.emit(Events.VALIDATION_BYPASS_CHECK_REQUESTED, {
      errors: allErrors,
      stixType,
      bypassRules,
    });

    // The handler returns { errors, warnings }
    const bypassResult = results?.[0] ?? { errors: allErrors, warnings: [] };

    return { errors: bypassResult.errors, warnings: bypassResult.warnings };
  }

  /**
   * Creates a new STIX object or a new version of an existing object.
   *
   * Pipeline stages:
   *   1. ANALYZE REQUEST — validate type, determine new vs new-version
   *   2. COMPOSE OBJECT — strip server-controlled fields, generate ATT&CK ID + external refs
   *   3. SET SERVER-CONTROLLED FIELDS — spec version, identity refs, marking definitions
   *   4. LIFECYCLE HOOKS — subclass data transformations (beforeCreate)
   *   5. VALIDATE WITH ADM — full schema validation on the composed object
   *   6. PERSIST — save document, run afterCreate hook, emit event (skip if dryRun)
   *
   * @param {Object} data - The request data ({ stix, workspace })
   * @param {Object} [options] - Options
   * @param {boolean} [options.import] - If true, use the import path (STIX bundle import)
   * @param {string} [options.userAccountId] - The authenticated user's account ID
   * @param {string} [options.parentTechniqueId] - Parent technique ATT&CK ID (for subtechniques)
   * @param {boolean} [options.dryRun] - If true, compose and validate but skip persistence
   * @param {object} [options.automationContext] - Optional automation metadata for logging ({ automationName, runId })
   * @returns {Object} The created document (or composed data if dryRun) with warnings array
   */
  async create(data, options) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() => BaseService.prototype.create.call(this, data, options));
    }
    options = { ...options };

    // ──────────────────────────────────────────────
    // 1. ANALYZE REQUEST
    // ──────────────────────────────────────────────
    if (data?.stix?.type !== this.type) {
      throw new InvalidTypeError();
    }

    if (options.import) {
      return this._createFromImport(data, options);
    }
    const attempt = await numberedAuthoring.begin(this, data, options);
    if (attempt?.replay) return attempt.replay;

    // Determine if this is a new object or a new version of an existing object
    let existingVersion = attempt?.head ?? null;
    if (!existingVersion && data.stix?.id) {
      existingVersion = await this.repository.retrieveLatestByStixIdLean(data.stix.id);
      if (existingVersion) {
        logger.debug(
          `Found existing version(s) with stix.id: ${data.stix.id}, will reuse attack_id: ${existingVersion.workspace?.attack_id}`,
        );
      }
    }
    // TODO: diff analysis — compare posted fields vs existingVersion fields

    // ──────────────────────────────────────────────
    // 2. COMPOSE OBJECT
    // ──────────────────────────────────────────────

    // For matrices, capture the external_id from the client-provided ATT&CK reference
    // before stripping removes it. Matrices don't have auto-generated ATT&CK IDs;
    // their external_id is the domain name (e.g., "enterprise-attack").
    let matrixExternalId;
    if (data.stix?.type === 'x-mitre-matrix') {
      matrixExternalId =
        findAttackExternalReference(existingVersion?.stix?.external_references)?.external_id ||
        findAttackExternalReference(data.stix?.external_references)?.external_id;
    }

    BaseService.stripServerControlledFields(data, options);
    BaseService.stripEmptyStrings(data.stix);
    BaseService.stripEmptyStrings(data.workspace);
    BaseService.normalizeDateFields(data);
    data.stix.external_references = data.stix.external_references || [];

    // Generate or reuse the ATT&CK ID
    if (attackIdGenerator.requiresAttackId(this.type)) {
      let attackId;

      if (existingVersion) {
        // Reuse the attack_id from the existing version
        attackId = existingVersion.workspace.attack_id;
        logger.debug(`Reusing ATT&CK ID from existing version: ${attackId}`);
      } else {
        const isSubtechnique = data.stix?.x_mitre_is_subtechnique === true;
        const parentTechniqueId = options?.parentTechniqueId;

        // Validate subtechnique requirements
        if (isSubtechnique && !parentTechniqueId) {
          logger.warn(
            'Subtechniques require a parentTechniqueId query parameter. Provide the parent technique ATT&CK ID (e.g., T1234).',
          );
          // TODO start throwing after migrating workflow to BE
          // throw new InvalidPostOperationError(
          //   'Subtechniques require a parentTechniqueId query parameter. Provide the parent technique ATT&CK ID (e.g., T1234).',
          // );
        }
        if (!isSubtechnique && parentTechniqueId) {
          logger.warn(
            'parentTechniqueId query parameter is only valid for subtechniques (x_mitre_is_subtechnique: true).',
          );
          // TODO start throwing after migrating workflow to BE
          // throw new InvalidPostOperationError(
          //   'parentTechniqueId query parameter is only valid for subtechniques (x_mitre_is_subtechnique: true).',
          // );
        }

        // Generate a new ATT&CK ID
        attackId = await attackIdGenerator.generateAttackId(
          this.type,
          this.repository,
          isSubtechnique,
          parentTechniqueId,
        );
        logger.debug(`Generated new ATT&CK ID: ${attackId}`);
      }

      data.workspace = data.workspace || {};
      data.workspace.attack_id = attackId;
    }

    // Generate and prepend the ATT&CK external reference
    let attackRef;
    if (matrixExternalId) {
      // Matrices derive their external reference from the domain name, not workspace.attack_id
      attackRef = buildAttackExternalReference(matrixExternalId, data.stix.type);
    } else {
      attackRef = createAttackExternalReference(data, { previousVersion: existingVersion });
    }
    if (attackRef) {
      data.stix.external_references.unshift(attackRef);
    }

    // TODO is this the best approach?
    if (data.stix.external_references.length === 0) {
      // remove field
      delete data.stix.external_references;
    }

    // ──────────────────────────────────────────────
    // 3. SET SERVER-CONTROLLED FIELDS
    // ──────────────────────────────────────────────
    // 3a. STIX fields
    data.stix.x_mitre_attack_spec_version = config.app.attackSpecVersion;
    // TODO: data.stix.modified = new Date().toISOString() (when server controls timestamps)

    const organizationIdentityRef = this.shouldSetOrganizationIdentityRefs()
      ? await this.retrieveOrganizationIdentityRef()
      : null;

    const existingObject = existingVersion;
    if (existingObject) {
      // Preserve latest creation provenance; only an absent creator may be explicitly set.
      data.stix.created =
        existingObject.stix.created instanceof Date
          ? existingObject.stix.created.toISOString()
          : existingObject.stix.created;
      if (existingObject.stix.created_by_ref !== undefined) {
        data.stix.created_by_ref = existingObject.stix.created_by_ref;
      }
      data.stix.revoked = existingObject.stix.revoked ?? false;
      if (organizationIdentityRef) {
        data.stix.x_mitre_modified_by_ref = organizationIdentityRef;
      }
    } else {
      // Brand-new object — set ID, created_by, modified_by, revoked
      if (!data.stix.id) {
        data.stix.id = `${data.stix.type}--${uuid.v4()}`;
      }
      if (!data.stix.created) {
        data.stix.created = new Date().toISOString();
      }
      data.stix.revoked = false;
      if (organizationIdentityRef) {
        data.stix.created_by_ref = organizationIdentityRef;
        data.stix.x_mitre_modified_by_ref = organizationIdentityRef;
      }
    }

    // Set modified timestamp if not set by client — set for both new and existing objects
    if (!data.stix.modified) {
      data.stix.modified = new Date().toISOString();
    }

    // Set default spec_version if not provided by client
    if (!data.stix.spec_version) {
      data.stix.spec_version = '2.1';
    }

    // 3b. Metadata fields
    if (options.userAccountId) {
      // TODO is this the best approach? We should explore using a DTO or similar pattern to avoid mutating the input data object directly
      if (!data.workspace.workflow) {
        data.workspace.workflow = {};
      }
      data.workspace.workflow.created_by_user_account = options.userAccountId;
    }
    await this.setDefaultMarkingDefinitionsForObject(data);

    // ──────────────────────────────────────────────
    // 4. LIFECYCLE HOOKS
    // ──────────────────────────────────────────────
    await this.beforeCreate(data, options);
    await lifecycle.assertAuthoring(data, existingObject);

    // ──────────────────────────────────────────────
    // 5. VALIDATE WITH ADM
    // ──────────────────────────────────────────────
    const { errors, warnings } = await this.validateComposedObject(data);

    if (errors.length > 0) {
      throw new ValidationError('ADM validation failed', { details: errors, warnings });
    }

    // ──────────────────────────────────────────────
    // 6. PERSIST (skip if dry-run)
    // ──────────────────────────────────────────────
    if (attempt) numberedAuthoring.stamp(data, attempt);
    else if (config.database.revisionStorage === 'numbered') {
      data.workspace ??= {};
      data.workspace.edit_number = 1;
    }
    if (options.dryRun) {
      return { ...data, warnings };
    }

    if (attempt) return numberedAuthoring.persist(this, attempt, data, options, warnings);
    const createdDocument = await this.repository.save(data);
    await this.afterCreate(createdDocument, options);
    await this.emitCreatedEvent(createdDocument, options);

    const result = createdDocument.toObject ? createdDocument.toObject() : createdDocument;
    result.warnings = warnings;
    await this._refreshReleaseTrackBackrefs(result);
    return result;
  }

  /**
   * Reject in-place mutation (PUT/DELETE) of a revision that any release
   * track pins in its members tier. Members are released content: mutating
   * or deleting the pinned document would silently change or break what the
   * track ships. Changes go through a new revision (POST) — which revision
   * sync captures — including retirement via x_mitre_deprecated.
   *
   * @param {Object} document - The stored document ({ workspace, stix })
   * @param {string} operation - Verb for the error message ('updated'|'deleted')
   */
  static async assertNotMemberPinned(document, operation) {
    const currentMemberPins = (document.workspace?.release_tracks || []).filter(
      (entry) => entry.tier === 'members',
    );
    const taggedMembershipService = require('../release-tracks/tagged-membership-service');
    const taggedPins = await taggedMembershipService.findPinsForRevision(
      document.stix.id,
      document.stix.modified,
    );

    if (currentMemberPins.length > 0 || taggedPins.length > 0) {
      const trackIds = [
        ...new Set([
          ...currentMemberPins.map((entry) => entry.id),
          ...taggedPins.map((entry) => entry.track_id),
        ]),
      ];
      throw new MemberPinnedRevisionError({
        details:
          `Revision ${document.stix.id} (modified ` +
          `${new Date(document.stix.modified).toISOString()}) is pinned in the members tier of ` +
          `release track(s) ${trackIds.join(', ')} and cannot be ` +
          `${operation} in place. Create a new revision instead (set x_mitre_deprecated on a ` +
          `new revision to retire the object).`,
        release_tracks: trackIds,
        tagged_releases: taggedPins,
      });
    }
  }

  static async assertNoMemberPinnedVersions(stixId, currentMemberPinned, operation) {
    const taggedMembershipService = require('../release-tracks/tagged-membership-service');
    const taggedPins = await taggedMembershipService.findPinsForObject(stixId);
    const currentTrackIds = currentMemberPinned.flatMap((document) =>
      (document.workspace?.release_tracks || [])
        .filter((entry) => entry.tier === 'members')
        .map((entry) => entry.id),
    );
    const trackIds = [
      ...new Set([...currentTrackIds, ...taggedPins.map((entry) => entry.track_id)]),
    ];

    if (trackIds.length > 0) {
      throw new MemberPinnedRevisionError({
        details:
          `Object ${stixId} has revision(s) pinned in the members tier of release track(s) ` +
          `${trackIds.join(', ')} and cannot be ${operation}. Create a new revision instead ` +
          `(set x_mitre_deprecated on a new revision to retire the object).`,
        release_tracks: trackIds,
        tagged_releases: taggedPins,
      });
    }
  }

  /**
   * Protect every exact revision captured by an active or in-progress graph
   * manifest. Pointer-only manifests hydrate relationships by exact revision
   * just like primary and secondary objects, so no versioned STIX payload is
   * exempt from this guard.
   */
  static async assertNotGraphPinned(document, operation) {
    const contentManifestService = require('../release-tracks/content-manifest-service');
    const pins = await contentManifestService.findPinsForRevision(
      document.stix.id,
      document.stix.modified,
    );
    if (pins.length === 0) return;

    throw new SnapshotGraphPinnedRevisionError({
      details:
        `Revision ${document.stix.id} (modified ` +
        `${new Date(document.stix.modified).toISOString()}) is referenced by ` +
        `${pins.length} release-track snapshot graph manifest(s) and cannot be ${operation} ` +
        'in place.',
      snapshot_graph_pins: pins,
    });
  }

  static async assertNoGraphPinnedVersions(stixId, operation) {
    const contentManifestService = require('../release-tracks/content-manifest-service');
    const pins = await contentManifestService.findPinsForObject(stixId);
    if (pins.length === 0) return;

    throw new SnapshotGraphPinnedRevisionError({
      details:
        `Object ${stixId} has revision(s) frozen in ${pins.length} release-track snapshot ` +
        `graph manifest(s) and cannot be ${operation}.`,
      snapshot_graph_pins: pins,
    });
  }

  /**
   * Refresh workspace.release_tracks on a response object after domain
   * events have run. The created/updated event is awaited, and its listeners
   * (member sync → backref reconciliation) may stamp release-track backrefs
   * onto the persisted document after the in-memory copy was composed —
   * without this, the response would hide backrefs the request itself
   * produced.
   *
   * @param {Object} result - The plain response object ({ workspace, stix })
   * @private
   */
  async _refreshReleaseTrackBackrefs(result) {
    if (!result?.stix?.id || !result?.stix?.modified) {
      return;
    }
    const backrefs = await this.repository.retrieveBackrefsByVersionLean(
      result.stix.id,
      result.stix.modified,
      result.workspace?.edit_number,
    );
    if (backrefs) {
      result.workspace = result.workspace || {};
      result.workspace.release_tracks = backrefs;
    }
  }

  /**
   * Import path for create(): handles STIX bundle imports where the object
   * already has server-controlled fields populated by the source system.
   *
   * @param {Object} data - The request data ({ stix, workspace })
   * @param {Object} options - Options passed from create()
   * @returns {Object} The created document
   * @private
   */
  async _createFromImport(data, options) {
    const {
      data: composed,
      warnings,
      throwIfValidating,
    } = await this.composeForImport(data, options);

    if (throwIfValidating) throw throwIfValidating;

    if (options.dryRun) {
      return { ...composed, warnings };
    }

    // Import-fidelity contract: bundle stix must be persisted byte-faithful.
    // Several `beforeCreate` hooks normally rewrite stix fields (e.g.
    // AnalyticsService stamps stix.name from the ATT&CK ID; SoftwareService
    // defaults stix.is_family). Those rewrites are intentional on user-driven
    // POST/PUT flows but must NOT run during import. We freeze stix before
    // invoking the hook so any forgotten `if (!options.import)` gate throws
    // a TypeError at the violating line instead of silently corrupting the
    // imported content. See app/lib/import-safety.js for the full rationale.
    deepFreezeStix(composed);
    await this.beforeCreate(composed, options);

    const createdDocument = await this.repository.save(composed);

    // Same contract applies to `afterCreate` and the listeners it triggers
    // via emitted domain events — anything that reaches stix on this freshly
    // saved document during import must crash, not silently mutate.
    deepFreezeStix(createdDocument);
    await this.afterCreate(createdDocument, options);
    await this.emitCreatedEvent(createdDocument, options);

    const result = createdDocument.toObject ? createdDocument.toObject() : createdDocument;
    result.warnings = warnings;
    return result;
  }

  /**
   * Compose and validate an object for import — no I/O, no events.
   *
   * Stamps `workspace.attack_id` from the bundle's ATT&CK external reference,
   * runs ADM validation (unless the object is revoked/deprecated), and
   * applies fail-open semantics by attaching `workspace.validation` when
   * errors are found and `options.validateContents` is not set.
   *
   * The result is a plain object ready to hand to `repository.save()` or
   * `repository.saveMany()`. The bundle-import path uses this directly so it
   * can batch persistence; the single-object import path wraps it in
   * `_createFromImport` to keep lifecycle hooks and event emission.
   *
   * @param {Object} data - The request data ({ stix, workspace })
   * @param {Object} options - Options passed from create()
   * @returns {Promise<{
   *   data: Object,
   *   warnings: Array,
   *   throwIfValidating: ValidationError|null,
   *   validationErrors: Array<{message,path,code,input}>
   * }>}
   *   - `validationErrors` is the full list of ADM errors that fired against
   *     this object (after bypass filtering). The bundle-import path uses it
   *     to surface per-object validation failures in
   *     `workspace.import_categories.errors` so an import response
   *     accurately reflects what was wrong — without that, fail-open mode
   *     silently buries the errors on each document and the import looks
   *     successful even when many objects are malformed.
   */
  async composeForImport(data, options) {
    // Strip workspace.validation — server-controlled; the fail-open block
    // below is the only legitimate writer of this field on the import path.
    // Strip workspace.release_tracks — server-controlled (see
    // stripServerControlledFields); imported objects must not claim membership.
    if (data.workspace) {
      delete data.workspace.edit_number;
      delete data.workspace.provenance;
      delete data.workspace.legacy_revision;
      delete data.workspace.validation;
      delete data.workspace.release_tracks;
      delete data.workspace.relationship_endpoints;
    }
    if (config.database.revisionStorage === 'numbered' && data.stix?.modified) {
      data.workspace ??= {};
      data.workspace.edit_number = 1;
    }

    // Extract ATT&CK ID from external_references and propagate to workspace.attack_id
    const attackIdInExternalReferences = attackIdGenerator.extractAttackIdFromExternalReferences(
      data.stix,
    );
    if (attackIdInExternalReferences) {
      data.workspace = data.workspace || {};
      data.workspace.attack_id = attackIdInExternalReferences;
    }

    // Skip validation entirely for revoked or deprecated objects
    const isRevoked = data.stix?.revoked === true;
    const isDeprecated = data.stix?.x_mitre_deprecated === true;

    let errors = [];
    let warnings = [];

    if (!isRevoked && !isDeprecated) {
      ({ errors, warnings } = await this.validateComposedObject(data));
    }

    let throwIfValidating = null;
    if (errors.length > 0) {
      if (options.validateContents) {
        throwIfValidating = new ValidationError('ADM validation failed', {
          details: errors,
          warnings,
        });
      } else {
        // Fail-open: store validation errors on the document
        const { ATTACK_SPEC_VERSION } = require('@mitre-attack/attack-data-model');
        const admPkg = require('@mitre-attack/attack-data-model/package.json');

        data.workspace = data.workspace || {};
        data.workspace.validation = {
          errors: errors.map((e) => ({ message: e.message, path: e.path, code: e.code })),
          attack_spec_version: ATTACK_SPEC_VERSION,
          adm_version: admPkg.version,
          validated_at: new Date(),
        };

        logger.warn(
          `Import: ${data.stix.id} has ${errors.length} validation error(s), storing on document`,
        );
      }
    }

    return { data, warnings, throwIfValidating, validationErrors: errors };
  }

  /**
   * Updates non-exported workspace metadata on an existing STIX revision.
   *
   * Pipeline stages:
   *   1. ANALYZE REQUEST — retrieve existing document by stixId + modified
   *   2. COMPOSE OBJECT — strip server-controlled fields, compose from existing document
   *   3. SET SERVER-CONTROLLED FIELDS — (future: bump modified timestamp)
   *   4. LIFECYCLE HOOKS — subclass data transformations (beforeUpdate)
   *   5. IMMUTABILITY + ADM VALIDATION — reject STIX changes, validate the composed object
   *   6. PERSIST — merge and save document, run afterUpdate hook (skip if dryRun)
   *
   * @param {string} stixId - The STIX ID of the object to update
   * @param {string} stixModified - The modified timestamp identifying the specific version
   * @param {Object} data - The request data ({ stix, workspace })
   * @param {Object} [options] - Options
   * @param {boolean} [options.dryRun] - If true, compose and validate but skip persistence
   * @returns {Object|null} The updated document (or composed data if dryRun), null if not found
   */
  async updateFull(stixId, stixModified, data, options) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() =>
        BaseService.prototype.updateFull.call(this, stixId, stixModified, data, options),
      );
    }
    options = options || {};

    // ──────────────────────────────────────────────
    // 1. ANALYZE REQUEST
    // ──────────────────────────────────────────────
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }
    if (!stixModified) {
      throw new MissingParameterError('modified');
    }

    // Revision identity is immutable in place: a PUT may not re-key the
    // document (release tracks pin revisions by stix.id + stix.modified;
    // re-keying would strand those pins). Re-keying must go through POST,
    // which creates a new revision that revision sync captures.
    if (data.stix?.id && data.stix.id !== stixId) {
      throw new BadRequestError({
        details: `Body stix.id (${data.stix.id}) must match the stixId path parameter (${stixId})`,
      });
    }
    if (
      data.stix?.modified &&
      new Date(data.stix.modified).getTime() !== new Date(stixModified).getTime()
    ) {
      throw new BadRequestError({
        details:
          `Body stix.modified (${data.stix.modified}) must match the modified path parameter ` +
          `(${stixModified}) — revision identity cannot be changed by an in-place update`,
      });
    }

    const attempt = await numberedAuthoring.begin(this, data, options, {
      id: stixId,
      modified: stixModified,
    });
    if (attempt?.replay) return attempt.replay;
    const document = await this.repository.retrieveOneByVersion(stixId, stixModified);
    if (!document) {
      return null;
    }
    if (attempt && document.stix.type !== data.stix.type) throw new InvalidTypeError();

    // ──────────────────────────────────────────────
    // 2. COMPOSE OBJECT
    // ──────────────────────────────────────────────

    // For matrices, capture the external_id before stripping removes the client-provided
    // ATT&CK reference. Used as a fallback when the stored document lacks one
    // (e.g., matrices created before ATT&CK ref generation was added).
    let matrixExternalId;
    if (data.stix?.type === 'x-mitre-matrix') {
      matrixExternalId =
        findAttackExternalReference(document.stix?.external_references)?.external_id ||
        findAttackExternalReference(data.stix?.external_references)?.external_id;
    }

    BaseService.stripServerControlledFields(data, options);
    BaseService.stripEmptyStrings(data.stix);
    BaseService.stripEmptyStrings(data.workspace);
    BaseService.normalizeDateFields(data);

    // Compose server-controlled fields from existing document
    data.stix.x_mitre_attack_spec_version = document.stix.x_mitre_attack_spec_version;
    data.stix.revoked = document.stix.revoked ?? false;

    // Workspace-only updates may originate from client STIX projections that
    // omit persisted revision fields. Restore them before comparing the STIX
    // revision for immutability.
    if (document.stix.x_mitre_modified_by_ref !== undefined) {
      data.stix.x_mitre_modified_by_ref = document.stix.x_mitre_modified_by_ref;
    }
    if (document.stix.object_marking_refs !== undefined) {
      data.stix.object_marking_refs = document.stix.object_marking_refs;
    }

    // Preserve x_mitre_is_subtechnique — changing subtechnique status requires
    // the dedicated conversion endpoints, not the generic update path.
    if (document.stix.x_mitre_is_subtechnique !== undefined) {
      data.stix.x_mitre_is_subtechnique = document.stix.x_mitre_is_subtechnique;
    }

    if (document.workspace?.attack_id) {
      data.workspace = data.workspace || {};
      data.workspace.attack_id = document.workspace.attack_id;
    }

    // Compose external_references: prepend existing ATT&CK ref onto user's refs
    data.stix.external_references = data.stix.external_references || [];
    const existingAttackRef = findAttackExternalReference(document.stix.external_references);
    if (existingAttackRef) {
      data.stix.external_references.unshift(existingAttackRef);
    } else if (matrixExternalId) {
      // Fallback for matrices created before ATT&CK ref generation was added
      const matrixRef = buildAttackExternalReference(matrixExternalId, data.stix.type);
      if (matrixRef) {
        data.stix.external_references.unshift(matrixRef);
      }
    }
    // A relationship may have no references. ADM permits omission, not [].
    if (attempt && data.stix.external_references.length === 0) {
      delete data.stix.external_references;
    }

    // ──────────────────────────────────────────────
    // 3. SET SERVER-CONTROLLED FIELDS
    // ──────────────────────────────────────────────
    // TODO: bump stix.modified if diff analysis detects changes
    // TODO: set x_mitre_modified_by_ref to current user's org identity

    // ──────────────────────────────────────────────
    // 4. LIFECYCLE HOOKS
    // ──────────────────────────────────────────────
    if (attempt) {
      data.workspace ??= {};
      data.stix.created = new Date(document.stix.created).toISOString();
      if (document.stix.created_by_ref !== undefined)
        data.stix.created_by_ref = document.stix.created_by_ref;
      data.workspace.workflow =
        document.workspace.workflow?.toObject?.() ?? document.workspace.workflow;
      await lifecycle.assertAuthoring(data, attempt.head);
    }
    await this.beforeUpdate(stixId, stixModified, data, document, options);

    // Only legacy PUT compares the entire payload for in-place immutability.
    // Numbered PUT inserts a distinct document after the same validation hooks.
    const persistedStix = JSON.parse(JSON.stringify(document.stix));
    const proposedStix = JSON.parse(JSON.stringify(data.stix));
    if (!attempt && !_.isEqual(persistedStix, proposedStix)) {
      throw new ImmutableStixRevisionError({
        stix_id: document.stix.id,
        stix_modified: new Date(document.stix.modified).toISOString(),
      });
    }

    // ──────────────────────────────────────────────
    // 5. VALIDATE WITH ADM
    // ──────────────────────────────────────────────
    const { errors, warnings } = await this.validateComposedObject(data);

    if (errors.length > 0) {
      throw new ValidationError('ADM validation failed', { details: errors, warnings });
    }

    // Validation passed — clear any stored validation issues from a previous import
    if (document.workspace?.validation) {
      data.workspace = data.workspace || {};
      data.workspace.validation = undefined;
    }

    // ──────────────────────────────────────────────
    // 6. PERSIST (skip if dry-run)
    // ──────────────────────────────────────────────
    if (attempt) numberedAuthoring.stamp(data, attempt);
    if (options.dryRun) return { ...data, warnings };

    if (attempt) {
      return numberedAuthoring.persist(this, attempt, data, options, warnings, document);
    }

    const newDocument = await this.repository.updateAndSave(document, data);

    if (newDocument === document) {
      // If the document previously had validation issues, explicitly unset them
      if (document.workspace?.validation !== undefined) {
        await this.repository.unsetField(document._id, 'workspace.validation');
      }

      await this.afterUpdate(newDocument, document);
      // PUT can now change workspace metadata only. STIX-domain update events
      // drive relationship advancement and release-track revision sync, so
      // emitting one here would misclassify metadata edits as new content.
      const result = newDocument.toObject ? newDocument.toObject() : newDocument;
      result.warnings = warnings;
      await this._refreshReleaseTrackBackrefs(result);
      return result;
    } else {
      throw new DatabaseError({
        details: 'Document could not be saved',
        document,
      });
    }
  }

  async _prepareReleaseTrackDeletion(stixId, stixModified) {
    // Standalone service callers need the same required listener as HTTP
    // requests. The listener owns all release-track writes.
    require('../release-tracks/object-deletion-service');
    const hasSurvivingVersions =
      stixModified !== undefined && (await this.repository.hasOtherVersions(stixId, stixModified));
    const backrefTrackIds = await this.repository.distinctReleaseTrackIds(stixId);
    const results = await EventBus.emitRequired(
      Events.RELEASE_TRACK_OBJECT_DELETION_REQUESTED,
      { stixId, stixModified, hasSurvivingVersions, backrefTrackIds },
      { minimumListeners: 1 },
    );
    return results.flatMap((result) => result.dynamicLatestTrackIds || []);
  }

  async _completeReleaseTrackDeletion(trackIds) {
    if (trackIds.length === 0) return;
    await EventBus.emitRequired(
      Events.RELEASE_TRACK_OBJECT_DELETION_COMPLETED,
      { trackIds },
      { minimumListeners: 1 },
    );
  }

  // TODO rename to deleteVersionByStixId and repurpose the existing name for deleting by the document's unique _id
  async deleteVersionById(stixId, stixModified) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() =>
        BaseService.prototype.deleteVersionById.call(this, stixId, stixModified),
      );
    }
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!stixModified) {
      throw new MissingParameterError('modified');
    }

    BaseService.assertLegacyDeletion();
    await this.beforeDeleteVersionById(stixId, stixModified);

    // Members-pinned revisions are released content — they must never be
    // deleted (the track's member entry would silently dangle).
    const existing = await this.repository.retrieveOneByVersion(stixId, stixModified);
    if (existing) {
      await BaseService.assertNotMemberPinned(existing, 'deleted');
      await BaseService.assertNotGraphPinned(existing, 'deleted');
    }
    const trackIds = await this._prepareReleaseTrackDeletion(stixId, stixModified);

    const document = await this.repository.findOneAndDelete(stixId, stixModified);
    // Dynamic selectors must move to the surviving latest revision only after
    // persistence. Also run on retries whose previous delete already succeeded.
    await this._completeReleaseTrackDeletion(trackIds);

    if (!document) {
      //Note: document is null if not found
      return null;
    }
    await this.afterDeleteVersionById(document);
    return document;
  }

  // ============================
  // Revoke Operation
  // ============================

  /**
   * Plan and validate the complete revocation under the shared graph lock.
   * Expected conflicts are rejected before any writes. Standalone MongoDB
   * cannot roll back unexpected persistence failures; these fail the request,
   * never become a successful workflow with a transfer-failed warning.
   */
  async revoke(stixId, data, options = {}) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() =>
        BaseService.prototype.revoke.call(this, stixId, data, options),
      );
    }
    const { LifecycleConflictError } = require('../../exceptions');
    const relationshipsRepository = require('../../repository/relationships-repository');
    if (!stixId) throw new MissingParameterError('stixId');
    if (!data?.revoking?.stixId) throw new MissingParameterError('revoking.stixId');
    if (!data?.revoking?.modified) throw new MissingParameterError('revoking.modified');
    if (stixId === data.revoking.stixId) throw new SelfRevocationError();

    const objectA = await this.repository.retrieveLatestByStixId(stixId);
    if (!objectA) throw new NotFoundError({ stix_id: stixId });
    if (objectA.stix.revoked) throw new AlreadyRevokedError({ stix_id: stixId });
    const objectB = await this.repository.retrieveLatestByStixId(data.revoking.stixId);
    if (!objectB || objectB.stix.type !== objectA.stix.type) {
      throw new NotFoundError({ stix_id: data.revoking.stixId });
    }
    if (
      lifecycle.inactive(objectB) ||
      new Date(objectB.stix.modified).getTime() !== new Date(data.revoking.modified).getTime()
    ) {
      throw new LifecycleConflictError('Replacement must be its active latest revision', {
        code: 'invalid_replacement',
        stix_id: objectB.stix.id,
      });
    }
    await this.beforeRevoke(objectA, objectB, options);

    const result = new WorkflowResult('revoke');
    const embedded = options.preserveRelationships
      ? await lifecycle.planEmbeddedTransfer(objectA, objectB)
      : [];
    const originals = await relationshipsRepository.retrieveAll({
      versions: 'latest',
      sourceOrTargetRef: stixId,
    });
    const retired = originals.map((document) => {
      const changed = lifecycle.revision(document);
      changed.stix.x_mitre_deprecated = true;
      return changed;
    });
    const transferred = [];
    const triple = (stix) => `${stix.source_ref}:${stix.relationship_type}:${stix.target_ref}`;
    if (options.preserveRelationships) {
      const existing = await relationshipsRepository.retrieveAll({
        versions: 'latest',
        sourceOrTargetRef: objectB.stix.id,
      });
      const triples = new Set(existing.map((document) => triple(document.stix)));
      for (const original of originals) {
        if (original.stix.relationship_type === 'subtechnique-of') {
          result.addWarning({
            message: 'Hierarchy relationship not transferred',
            reason: 'subtechnique-of',
            relationship: { id: original.stix.id },
          });
          continue;
        }
        const changed = lifecycle.revision(original);
        for (const field of ['source_ref', 'target_ref']) {
          if (changed.stix[field] === stixId) changed.stix[field] = objectB.stix.id;
        }
        if (triples.has(triple(changed.stix))) {
          result.addWarning({
            message: 'Duplicate relationship transfer skipped',
            skipped: { id: original.stix.id },
          });
          continue;
        }
        triples.add(triple(changed.stix));
        changed.stix.id = `relationship--${uuid.v4()}`;
        changed.stix.created = changed.stix.modified;
        transferred.push(changed);
      }
    }
    const now = new Date().toISOString();
    const revokedBy = {
      workspace: { workflow: {} },
      stix: {
        type: 'relationship',
        spec_version: '2.1',
        id: `relationship--${uuid.v4()}`,
        relationship_type: 'revoked-by',
        source_ref: stixId,
        target_ref: objectB.stix.id,
        created: now,
        modified: now,
      },
    };
    const writeOptions = { userAccountId: options.userAccountId, requireReferences: true };
    for (const document of [...embedded, ...retired, ...transferred, revokedBy]) {
      await lifecycle.createRevision(document, { ...writeOptions, dryRun: true });
    }
    const revokedData = lifecycle.revision(objectA);
    revokedData.stix.revoked = true;
    if (options.userAccountId) {
      revokedData.workspace = revokedData.workspace || {};
      revokedData.workspace.workflow = revokedData.workspace.workflow || {};
      revokedData.workspace.workflow.created_by_user_account = options.userAccountId;
    }
    if (options.dryRun) {
      result.setPrimary(revokedData);
      result.addModified(embedded);
      result.addDeprecated(retired);
      result.addCreated([...transferred, revokedBy]);
      return result.toJSON();
    }

    for (const document of embedded) {
      result.addModified(await lifecycle.createRevision(document, writeOptions));
    }
    for (const document of retired) {
      result.addDeprecated(await lifecycle.createRevision(document, writeOptions));
    }
    for (const document of transferred) {
      result.addCreated(await lifecycle.createRevision(document, writeOptions));
    }
    result.addCreated(await lifecycle.createRevision(revokedBy, writeOptions));
    // Refresh workspace metadata changed by inbound migrations before cloning A.
    const refreshedA = await this.repository.retrieveLatestByStixId(stixId);
    revokedData.workspace = refreshedA.toObject().workspace;
    delete revokedData.workspace?.release_tracks;
    if (config.database.revisionStorage === 'numbered') {
      revokedData.workspace.edit_number = 1;
      delete revokedData.workspace.provenance;
    }
    if (options.userAccountId) {
      revokedData.workspace.workflow = revokedData.workspace.workflow || {};
      revokedData.workspace.workflow.created_by_user_account = options.userAccountId;
    }
    const revokedDocument = await this.repository.save(revokedData);
    if (options.preserveRelationships) {
      await lifecycle.reconcileEmbeddedMetadata([objectA, objectB, ...embedded]);
      const refreshed = await this.repository.retrieveLatestByStixId(stixId);
      revokedDocument.workspace = refreshed.workspace;
    }
    result.setPrimary(revokedDocument);
    await this.afterRevoke(revokedDocument, objectB, options);
    result.mergeEventResults(await this.emitRevokedEvent(revokedDocument, objectB, options));
    await this._refreshReleaseTrackBackrefs(revokedDocument);
    return result.toJSON();
  }

  // Hard deletion can remove a different sibling than the one checked. C3
  // supplies the explicit, protection-aware soft-delete operation.
  static assertLegacyDeletion() {
    if (config.database.revisionStorage === 'numbered') {
      throw new ReleaseConflictError('Legacy deletion is unavailable for numbered storage');
    }
  }

  // TODO rename to deleteManyByStixId
  async deleteById(stixId) {
    if (!graphWriteLock.isHeld()) {
      return graphWriteLock.run(() => BaseService.prototype.deleteById.call(this, stixId));
    }
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }
    BaseService.assertLegacyDeletion();
    await this.beforeDeleteById(stixId);

    // Deleting all versions must not destroy a members-pinned revision
    const memberPinned = await this.repository.retrieveMemberPinnedVersionsLean(stixId);
    await BaseService.assertNoMemberPinnedVersions(stixId, memberPinned, 'deleted');
    await BaseService.assertNoGraphPinnedVersions(stixId, 'deleted');

    await this._prepareReleaseTrackDeletion(stixId);

    const result = await this.repository.deleteMany(stixId);
    if (result.deletedCount > 0) {
      await this.afterDeleteById(stixId, result);
    }
    return result;
  }
}

module.exports = BaseService;
