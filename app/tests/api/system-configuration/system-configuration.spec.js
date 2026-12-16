const request = require('supertest');
const { expect } = require('expect');

const database = require('../../../lib/database-in-memory');
const databaseConfiguration = require('../../../lib/database-configuration');
const systemConfigurationService = require('../../../services/system/system-configuration-service');
const UserAccount = require('../../../models/user-account-model');
const login = require('../../shared/login');
const config = require('../../../config/config');
const logger = require('../../../lib/logger');
logger.level = 'debug';

const amberStixId = 'marking-definition--f88d31f6-486f-44da-b317-01333bde0b82';

const markingDefinitionData = {
  workspace: {
    workflow: {
      state: 'work-in-progress',
    },
  },
  stix: {
    spec_version: '2.1',
    type: 'marking-definition',
    definition_type: 'statement',
    definition: { statement: 'This is a marking definition.' },
    created_by_ref: 'identity--6444f546-6900-4456-b3b1-015c88d70dab',
  },
};

describe('System Configuration API', function () {
  let app;
  let passportCookie;

  before(async function () {
    // Establish the database connection
    // Use an in-memory database that we spin up for the test
    await database.initializeConnection();

    // Check for a valid database configuration
    await databaseConfiguration.checkSystemConfiguration();

    // Enable ADM validation; the request payloads in this spec are ADM-compliant
    config.validateRequests.withAttackDataModel = true;
    config.validateRequests.withOpenApi = true;

    // Initialize the express app
    app = await require('../../../index').initializeApp();

    // Log into the app
    passportCookie = await login.loginAnonymous(app);
  });

  it('GET /api/config/system-version returns the system version info', async function () {
    const res = await request(app)
      .get('/api/config/system-version')
      .set('Accept', 'application/json')
      .expect(200)
      .expect('Content-Type', /json/);

    expect(res.body).toEqual({
      name: config.app.name,
      version: config.app.version,
      gitCommit: config.app.gitCommit,
      buildDate: config.app.buildDate,
      attackSpecVersion: config.app.attackSpecVersion,
    });
  });

  it('GET /api/config/allowed-values returns the allowed values', async function () {
    const res = await request(app)
      .get('/api/config/allowed-values')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the list of allowed values
    const allowedValues = res.body;
    expect(allowedValues).toBeDefined();
    expect(Array.isArray(allowedValues)).toBe(true);

    const expectedObjectType = 'technique';
    const expectedPropertyName = 'x_mitre_platforms';
    const expectedDomainName = 'enterprise-attack';
    const expectedPropertyValue = 'Linux';

    // Test some content
    const techniqueAllowedValues = allowedValues.find(
      (item) => item.objectType === expectedObjectType,
    );
    expect(techniqueAllowedValues).toBeDefined();

    const propertyAllowedValues = techniqueAllowedValues.properties.find(
      (item) => item.propertyName === expectedPropertyName,
    );
    expect(propertyAllowedValues).toBeDefined();

    const domainAllowedValues = propertyAllowedValues.domains.find(
      (item) => item.domainName === expectedDomainName,
    );
    expect(domainAllowedValues).toBeDefined();
    expect(domainAllowedValues.allowedValues).toEqual(
      expect.arrayContaining([expectedPropertyValue, 'Office Suite', 'Identity Provider']),
    );
    expect(domainAllowedValues.allowedValues).not.toContain('Google Workspace');
    expect(domainAllowedValues.allowedValues).not.toContain('Azure AD');

    const configuredPlatforms = [
      ...new Set(
        allowedValues.flatMap((item) =>
          item.properties
            .filter((property) => property.propertyName === expectedPropertyName)
            .flatMap((property) => property.domains.flatMap((domain) => domain.allowedValues)),
        ),
      ),
    ].sort();
    expect(configuredPlatforms).not.toContain('Google Workspace');
    expect(configuredPlatforms).not.toContain('Azure AD');
  });

  it('GET /api/config/organization-identity returns the organizaton identity', async function () {
    const res = await request(app)
      .get('/api/config/organization-identity')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the organization identity
    const identity = res.body;
    expect(identity).toBeDefined();
  });

  it('GET /api/config/authn returns the available authentication mechanisms', async function () {
    const res = await request(app)
      .get('/api/config/authn')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the list of authentication mechanisms
    const authnConfig = res.body;
    expect(authnConfig).toBeDefined();
    expect(authnConfig.mechanisms).toBeDefined();
    expect(Array.isArray(authnConfig.mechanisms)).toBe(true);
  });

  let amberTlpMarkingDefinition;
  it('GET /api/marking-definitions returns the static TLP marking definitions', async function () {
    const res = await request(app)
      .get('/api/marking-definitions')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the pre-defined TLP marking definitions
    const markingDefinitions = res.body;
    expect(markingDefinitions).toBeDefined();
    expect(Array.isArray(markingDefinitions)).toBe(true);
    expect(markingDefinitions.length).toBe(4);

    amberTlpMarkingDefinition = markingDefinitions.find((x) => x.stix.id === amberStixId);
    expect(amberTlpMarkingDefinition).toBeDefined();
  });

  it('PUT /api/marking-definitions fails to update a static marking definition', async function () {
    amberTlpMarkingDefinition.stix.description = 'This is an updated marking definition.';
    const body = amberTlpMarkingDefinition;
    await request(app)
      .put('/api/marking-definitions/' + amberTlpMarkingDefinition.stix.id)
      .send(body)
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(400);
  });

  it('GET /api/config/default-marking-definitions returns an empty array since no default has been set', async function () {
    const res = await request(app)
      .get('/api/config/default-marking-definitions')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get an empty array
    const defaultMarkingDefinitions = res.body;
    expect(defaultMarkingDefinitions).toBeDefined();
    expect(Array.isArray(defaultMarkingDefinitions)).toBe(true);
    expect(defaultMarkingDefinitions.length).toBe(0);
  });

  let markingDefinition;
  it('POST /api/marking-definitions creates a marking definition', async function () {
    const timestamp = new Date().toISOString();
    markingDefinitionData.stix.created = timestamp;
    const body = markingDefinitionData;
    const res = await request(app)
      .post('/api/marking-definitions')
      .send(body)
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(201)
      .expect('Content-Type', /json/);

    // We expect to get the created marking definition
    markingDefinition = res.body;
    expect(markingDefinition).toBeDefined();
  });

  it('POST /api/config/default-marking-definitions sets the default marking definitions', async function () {
    const body = [markingDefinition.stix.id];
    const res = await request(app)
      .post('/api/config/default-marking-definitions')
      .send(body)
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(204);

    // We expect the response body to be an empty object
    expect(res.body).toBeDefined();
    expect(Object.getOwnPropertyNames(res.body)).toHaveLength(0);
  });

  it('GET /api/config/default-marking-definitions returns an array containing the marking definition', async function () {
    const res = await request(app)
      .get('/api/config/default-marking-definitions')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get an empty array
    const defaultMarkingDefinitions = res.body;
    expect(defaultMarkingDefinitions).toBeDefined();
    expect(Array.isArray(defaultMarkingDefinitions)).toBe(true);
    expect(defaultMarkingDefinitions.length).toBe(1);
    expect(defaultMarkingDefinitions[0].stix.id).toBe(markingDefinition.stix.id);
  });

  it('GET /api/config/default-marking-definitions returns an array containing the marking definition reference', async function () {
    const res = await request(app)
      .get('/api/config/default-marking-definitions?refOnly=true')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get an empty array
    const defaultMarkingDefinitions = res.body;
    expect(defaultMarkingDefinitions).toBeDefined();
    expect(Array.isArray(defaultMarkingDefinitions)).toBe(true);
    expect(defaultMarkingDefinitions.length).toBe(1);
    expect(defaultMarkingDefinitions[0]).toBe(markingDefinition.stix.id);
  });

  it('GET /api/config/organization-namespace returns the default namespace', async function () {
    const res = await request(app)
      .get('/api/config/organization-namespace')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the default namespace
    const namespace = res.body;
    expect(namespace).toBeDefined();
    expect(namespace.range_start).toBeNull();
    expect(namespace.prefix).toBeNull();
  });

  const testNamespace = { range_start: 3000, prefix: 'TESTORG' };
  it('POST /api/config/organization-namespace sets the organization namespace', async function () {
    const body = testNamespace;
    const res = await request(app)
      .post('/api/config/organization-namespace')
      .send(body)
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(204);

    // We expect the response body to be an empty object
    expect(res.body).toBeDefined();
    expect(Object.getOwnPropertyNames(res.body)).toHaveLength(0);
  });

  it('GET /api/config/organization-namespace returns the updated namespace', async function () {
    const res = await request(app)
      .get('/api/config/organization-namespace')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    // We expect to get the default namespace
    const namespace = res.body;
    expect(namespace).toBeDefined();
    expect(namespace.range_start).toBe(testNamespace.range_start);
    expect(namespace.prefix).toBe(testNamespace.prefix);
  });

  it('GET /api/config/mitre-identity-writes returns the default setting', async function () {
    const res = await request(app)
      .get('/api/config/mitre-identity-writes')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    const mitreIdentityWrites = res.body;
    expect(mitreIdentityWrites).toBeDefined();
    expect(mitreIdentityWrites.enabled).toBe(false);
  });

  it('POST /api/config/mitre-identity-writes sets the setting', async function () {
    const res = await request(app)
      .post('/api/config/mitre-identity-writes')
      .send({ enabled: true })
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(204);

    expect(res.body).toBeDefined();
    expect(Object.getOwnPropertyNames(res.body)).toHaveLength(0);
  });

  it('GET /api/config/mitre-identity-writes returns the updated setting', async function () {
    const res = await request(app)
      .get('/api/config/mitre-identity-writes')
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(200)
      .expect('Content-Type', /json/);

    const mitreIdentityWrites = res.body;
    expect(mitreIdentityWrites).toBeDefined();
    expect(mitreIdentityWrites.enabled).toBe(true);
  });

  it('POST /api/config/mitre-identity-writes rejects invalid settings', async function () {
    await request(app)
      .post('/api/config/mitre-identity-writes')
      .send({ enabled: 'true' })
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(400);
  });

  it('POST /api/config/mitre-identity-writes disables the setting', async function () {
    await request(app)
      .post('/api/config/mitre-identity-writes')
      .send({ enabled: false })
      .set('Accept', 'application/json')
      .set('Cookie', `${passportCookie.name}=${passportCookie.value}`)
      .expect(204);
  });

  describe('Instance banner', function () {
    const url = '/api/config/instance-banner';
    const settingsUrl = `${url}/settings`;
    const enabledBanner = {
      enabled: true,
      message: 'Production\nMaintenance Friday at 5 PM',
      color: 'purple',
    };
    const asAdmin = (method) =>
      request(app)
        [method](settingsUrl)
        .set('Cookie', `${passportCookie.name}=${passportCookie.value}`);

    it('defaults to disabled and saves multiline text across requests and visibility changes', async function () {
      await request(app).get(url).expect(204);
      expect((await asAdmin('get').expect(200)).body).toEqual({
        enabled: false,
        message: '',
        color: 'amber',
      });

      expect((await asAdmin('put').send(enabledBanner).expect(200)).body).toEqual(enabledBanner);
      const { message, color } = enabledBanner;
      const visible = await request(app).get(url).expect(200).expect('Cache-Control', 'no-store');
      expect(visible.body).toEqual({ message, color });

      const disabledBanner = { ...enabledBanner, enabled: false };
      await asAdmin('put').send(disabledBanner).expect(200);
      await request(app).get(url).expect(204);
      expect((await asAdmin('get').expect(200)).body).toEqual(disabledBanner);

      await asAdmin('put')
        .send({ ...disabledBanner, enabled: true })
        .expect(200);
      expect((await request(app).get(url).expect(200)).body).toEqual({ message, color });
    });

    it('rejects invalid changes and restricts settings to administrators', async function () {
      await asAdmin('put')
        .send({ ...enabledBanner, message: ' \n ' })
        .expect(400);
      await asAdmin('put')
        .send({ ...enabledBanner, color: 'invalid' })
        .expect(400);
      await asAdmin('put')
        .send({ ...enabledBanner, message: 'x'.repeat(241) })
        .expect(400);
      await request(app).put(settingsUrl).send(enabledBanner).expect(401);
      await request(app).get(settingsUrl).expect(401);

      const { id, role } = await systemConfigurationService.retrieveAnonymousUserAccount();
      try {
        await UserAccount.updateOne({ id }, { $set: { role: 'visitor' } });
        const asVisitor = await login.loginAnonymous(app);
        const cookie = `${asVisitor.name}=${asVisitor.value}`;
        await request(app).get(url).set('Cookie', cookie).expect(200);
        await request(app).get(settingsUrl).set('Cookie', cookie).expect(401);
        await request(app).put(settingsUrl).set('Cookie', cookie).send(enabledBanner).expect(401);
      } finally {
        await UserAccount.updateOne({ id }, { $set: { role } });
      }
      expect((await asAdmin('get').expect(200)).body).toEqual(enabledBanner);
    });
  });

  after(async function () {
    await database.closeConnection();
  });
});
