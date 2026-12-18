'use strict';

const config = require('../../config/config');
const { BaseService } = require('../meta-classes');
const tacticsRepository = require('../../repository/tactics-repository');
const { Tactic: TacticType } = require('../../lib/types');
const techniquesService = require('./techniques-service');
const { BadlyFormattedParameterError, MissingParameterError } = require('../../exceptions');
const EventBus = require('../../lib/event-bus');
const EventConstants = require('../../lib/event-constants');
const logger = require('../../lib/logger');
const { LifecycleConflictError } = require('../../exceptions');
const rename = Symbol('tacticRename');

function checkRename(oldShortname, newShortname) {
  if (!oldShortname || oldShortname === newShortname) return false;
  // Neither legacy cascade preserves immutable edits and operation provenance.
  if (config.database.revisionStorage === 'numbered') {
    throw new LifecycleConflictError(
      'Tactic renames require a separate technique revision operation',
      {
        code: 'tactic_rename_requires_fanout',
      },
    );
  }
  return Boolean(newShortname);
}

/**
 * Service for managing tactics
 *
 * Lifecycle hooks:
 * - beforeUpdate: Rejects unsafe numbered shortname cascades before persistence
 * - afterUpdate: Emits domain event when shortname changes so TechniquesService can
 *   update kill_chain_phases.phase_name on all connected techniques
 *
 * Events emitted (listened to by TechniquesService):
 * - x-mitre-tactic::shortname-changed
 */
class TacticsService extends BaseService {
  static techniquesService = null;

  static techniqueMatchesTactic(tactic) {
    return function (technique) {
      // A tactic matches if the technique has a kill chain phase such that:
      //   1. The phase's kill_chain_name matches one of the tactic's kill chain names (which are derived from the tactic's x_mitre_domains)
      //   2. The phase's phase_name matches the tactic's x_mitre_shortname
      // Convert the tactic's domain names to kill chain names
      if (!tactic.stix.x_mitre_domains?.length) {
        return false;
      }
      const tacticKillChainNames = tactic.stix.x_mitre_domains.map(
        (domain) => config.domainToKillChainMap[domain],
      );
      return technique.stix.kill_chain_phases?.some(
        (phase) =>
          phase.phase_name === tactic.stix.x_mitre_shortname &&
          tacticKillChainNames.includes(phase.kill_chain_name),
      );
    };
  }

  /**
   * Detect shortname changes when creating a new version of an existing tactic.
   * Compares against the current latest version; stores the change so afterCreate
   * can emit the domain event.
   */
  async beforeCreate(data, options = {}) {
    if (!data.stix?.id) {
      return; // Brand-new tactic — no previous version to compare against
    }

    const previousVersion = await tacticsRepository.retrieveLatestByStixId(data.stix.id);
    const oldShortname = previousVersion?.stix?.x_mitre_shortname;
    const newShortname = data.stix.x_mitre_shortname;
    if (checkRename(oldShortname, newShortname)) {
      options[rename] = { oldShortname, newShortname };
    } else {
      delete options[rename];
    }
  }

  /**
   * Emit a domain event when a new tactic version has a changed x_mitre_shortname.
   * TechniquesService will create new technique versions to propagate the change.
   */
  async afterCreate(document, options = {}) {
    if (options[rename]) {
      const { oldShortname, newShortname } = options[rename];

      logger.info(
        `TacticsService: New tactic version with x_mitre_shortname change '${oldShortname}' -> '${newShortname}', emitting event`,
        { tacticId: document.stix.id },
      );

      await EventBus.emit(EventConstants.TACTIC_SHORTNAME_CHANGED, {
        tacticId: document.stix.id,
        oldShortname,
        newShortname,
        domains: document.stix.x_mitre_domains || [],
        createNewVersion: true,
      });
    }
  }

  /**
   * Detect changes to x_mitre_shortname before the update is persisted.
   */
  async beforeUpdate(_id, _modified, data, existingDocument) {
    checkRename(existingDocument.stix.x_mitre_shortname, data.stix.x_mitre_shortname);
  }

  /**
   * Emit a domain event when x_mitre_shortname changed so TechniquesService can
   * update kill_chain_phases.phase_name on all connected techniques.
   */
  async afterUpdate(updatedDocument, previousDocument) {
    const oldShortname = previousDocument?.stix?.x_mitre_shortname;
    const newShortname = updatedDocument.stix.x_mitre_shortname;
    if (checkRename(oldShortname, newShortname)) {
      logger.info(
        `TacticsService: x_mitre_shortname changed '${oldShortname}' -> '${newShortname}', emitting event`,
        { tacticId: updatedDocument.stix.id },
      );

      await EventBus.emit(EventConstants.TACTIC_SHORTNAME_CHANGED, {
        tacticId: updatedDocument.stix.id,
        oldShortname,
        newShortname,
        domains: updatedDocument.stix.x_mitre_domains || [],
      });
    }
  }

  static getPageOfData(data, options) {
    const startPos = options.offset;
    const endPos =
      options.limit === 0 ? data.length : Math.min(options.offset + options.limit, data.length);

    return data.slice(startPos, endPos);
  }

  async retrieveTechniquesForTactic(stixId, modified, options) {
    // Retrieve the techniques associated with the tactic (the tactic identified by stixId and modified date)
    if (!stixId) {
      throw new MissingParameterError('stixId');
    }

    if (!modified) {
      throw new MissingParameterError('modified');
    }

    try {
      const tactic = await this.repository.retrieveOneByVersion(stixId, modified);

      // Note: document is null if not found
      if (!tactic) {
        return null;
      } else {
        const allTechniques = await techniquesService.retrieveAll({});
        const filteredTechniques = allTechniques.filter(
          TacticsService.techniqueMatchesTactic(tactic),
        );
        const pagedResults = TacticsService.getPageOfData(filteredTechniques, options);

        if (options.includePagination) {
          const returnValue = {
            pagination: {
              total: pagedResults.length,
              offset: options.offset,
              limit: options.limit,
            },
            data: pagedResults,
          };
          return returnValue;
        } else {
          return pagedResults;
        }
      }
    } catch (err) {
      if (err.name === 'CastError') {
        throw new BadlyFormattedParameterError({ parameterName: 'stixId' });
      } else {
        throw err;
      }
    }
  }
}

module.exports = new TacticsService(TacticType, tacticsRepository);
