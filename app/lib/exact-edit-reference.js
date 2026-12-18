'use strict';

const { z } = require('zod');
const { stixIdentifierSchema } = require('@mitre-attack/attack-data-model');

// Wire identity for revisioned content. Unlike a track selector, it cannot float
// to latest. Reject sub-millisecond values Mongo Date cannot represent exactly.
const revisionReferenceSchema = z.strictObject({
  object_ref: stixIdentifierSchema,
  object_modified: z.iso.datetime().refine((value) => /:\d{2}(?:\.\d{1,3}0*)?Z$/.test(value)),
});
const exactEditReferenceSchema = revisionReferenceSchema.extend({
  edit_number: z.int().positive(),
});

function revisionFilter(reference) {
  const { object_ref, object_modified } = revisionReferenceSchema.parse(reference);
  return { 'stix.id': object_ref, 'stix.modified': new Date(object_modified) };
}

// Construct the complete selector or throw before a repository read. In
// particular, a missing edit is not shorthand for edit 1 or the current head.
function exactEditFilter(reference) {
  const { object_ref, object_modified, edit_number } = exactEditReferenceSchema.parse(reference);
  return {
    'stix.id': object_ref,
    'stix.modified': new Date(object_modified),
    'workspace.edit_number': edit_number,
  };
}

module.exports = {
  revisionReferenceSchema,
  exactEditReferenceSchema,
  exactEditFilter,
  revisionFilter,
};
