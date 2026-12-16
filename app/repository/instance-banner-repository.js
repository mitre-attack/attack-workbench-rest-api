'use strict';

const InstanceBanner = require('../models/instance-banner-model');
const { DatabaseError } = require('../exceptions');

const id = 'instance-banner';

exports.retrieve = async function () {
  try {
    return await InstanceBanner.findById(id).lean();
  } catch (err) {
    throw new DatabaseError(err);
  }
};

exports.save = async function (settings) {
  try {
    await InstanceBanner.updateOne({ _id: id }, { $set: settings }, { upsert: true });
  } catch (err) {
    throw new DatabaseError(err);
  }
};
