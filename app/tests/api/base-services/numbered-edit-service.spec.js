'use strict';

const assert = require('node:assert/strict');
const sinon = require('sinon');
const BaseService = require('../../../services/meta-classes/base.service');
const objects = require('../../../services/stix/attack-objects-service');
const relationships = require('../../../services/stix/relationships-service');
const { IdentityServiceError } = require('../../../exceptions');

const pair = {
  object_ref: 'course-of-action--edc72f48-d662-4772-8a09-8be7752a02be',
  object_modified: '2026-11-30T10:00:00.000Z',
};
const exact = { ...pair, edit_number: 2 };

describe('Numbered object service reads', function () {
  let repo, service, enrich;
  beforeEach(function () {
    repo = {
      retrieveOneByVersion: sinon.stub(),
      retrieveExactEditLean: sinon.stub(),
      retrieveRevisionHeadLean: sinon.stub(),
    };
    service = new BaseService(null, repo);
    enrich = sinon.stub(service, 'addCreatedByAndModifiedByIdentities').resolves();
  });
  afterEach(function () {
    sinon.restore();
  });

  it('uses the requested selector without changing the original legacy lookup', async function () {
    const old = {},
      head = {},
      legacy = {};
    repo.retrieveExactEditLean.withArgs(exact).resolves(old);
    repo.retrieveRevisionHeadLean.withArgs(pair).resolves(head);
    repo.retrieveOneByVersion.withArgs(pair.object_ref, pair.object_modified).resolves(legacy);
    assert.equal(await service.retrieveExactEdit(exact), old);
    assert.equal(await service.retrieveRevisionHead(pair), head);
    assert.equal(await service.retrieveVersionById(pair.object_ref, pair.object_modified), legacy);
    sinon.assert.calledOnce(repo.retrieveOneByVersion);
    sinon.assert.calledThrice(enrich);
  });
  it('returns null on miss without enrichment or fallback', async function () {
    repo.retrieveExactEditLean.resolves(null);
    assert.equal(await service.retrieveExactEdit(exact), null);
    sinon.assert.notCalled(enrich);
    sinon.assert.notCalled(repo.retrieveOneByVersion);
    sinon.assert.notCalled(repo.retrieveRevisionHeadLean);
  });
  it('distinguishes repository failure from identity enrichment failure', async function () {
    const failure = new Error('storage unavailable');
    repo.retrieveRevisionHeadLean.rejects(failure);
    await assert.rejects(service.retrieveRevisionHead(pair), (err) => err === failure);
    repo.retrieveRevisionHeadLean.resolves({});
    enrich.rejects(new Error('identity unavailable'));
    await assert.rejects(service.retrieveRevisionHead(pair), IdentityServiceError);
  });
  it('dispatches generic relationship reads to their owning service without enriching twice', async function () {
    const rel = {
      ...pair,
      object_ref: pair.object_ref.replace('course-of-action', 'relationship'),
    };
    const relEdit = { ...rel, edit_number: 2 };
    const read = sinon.stub(relationships, 'retrieveExactEdit').resolves({});
    const head = sinon.stub(relationships, 'retrieveRevisionHead').resolves(null);
    const outer = sinon.stub(objects, 'addCreatedByAndModifiedByIdentities');
    assert.deepEqual(await objects.retrieveExactEdit(relEdit), {});
    assert.equal(await objects.retrieveRevisionHead(rel), null);
    sinon.assert.calledOnceWithExactly(read, relEdit, false);
    read.resetHistory();
    assert.deepEqual(await objects.retrieveExactEdit(relEdit, true), {});
    sinon.assert.calledOnceWithExactly(read, relEdit, true);
    sinon.assert.calledOnceWithExactly(head, rel);
    sinon.assert.notCalled(outer);
  });
});
