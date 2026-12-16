'use strict';

const mongoose = require('mongoose');

const schema = new mongoose.Schema(
  {
    _id: String,
    enabled: { type: Boolean, required: true },
    message: { type: String, default: '' },
    color: { type: String, required: true },
  },
  { bufferCommands: false },
);

module.exports = mongoose.model('InstanceBanner', schema);
