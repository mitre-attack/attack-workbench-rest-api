'use strict';

// Read-only preflight for unresolved snapshot member pairs, not a general migration validator.
const TIERS = ['members', 'staged', 'candidates', 'quarantine'];
const REGISTRY = 'releaseTrackRegistry';
const HEADERS = 'releaseTrackContentManifests';
const ENTRIES = 'releaseTrackContentManifestEntries';
const key = (id, date) => JSON.stringify([id, date]);
const exact = (p) => typeof p?.object_ref === 'string' && p.object_modified instanceof Date;

async function inspectMemberPinDependencies(db) {
  const names = new Set(
    (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).map(
      (c) => c.name,
    ),
  );
  const unknown = new Set();
  for (const name of [REGISTRY, HEADERS, ENTRIES, 'attackObjects', 'relationships']) {
    if (!names.has(name)) unknown.add(`missing collection: ${name}`);
  }
  for (const name of ['releaseTrackGraphManifests', 'releaseTrackGraphManifestEntries']) {
    if (names.has(name) && (await db.collection(name).findOne({}, { projection: { _id: 1 } })))
      unknown.add(`unexamined legacy storage: ${name}`);
  }
  const pairs = new Map();
  for (const collection of ['attackObjects', 'relationships']) {
    for await (const { stix } of db
      .collection(collection)
      .find({}, { projection: { 'stix.id': 1, 'stix.modified': 1 } })) {
      if (stix?.modified instanceof Date) {
        const k = key(stix.id, stix.modified);
        pairs.set(k, (pairs.get(k) || 0) + 1);
      }
    }
  }
  const registry = await db
    .collection(REGISTRY)
    .find({}, { projection: { track_id: 1, tagged_releases: 1, latest_snapshot_modified: 1 } })
    .toArray();
  const registered = new Set(registry.map((r) => r.track_id));
  const headers = await db
    .collection(HEADERS)
    .find({}, { projection: { manifest_id: 1, state: 1, track_id: 1 } })
    .toArray();
  const manifests = new Map(headers.map((h) => [h.manifest_id, h.track_id]));
  const snapshots = new Map();
  const tracks = new Map();
  const findings = new Map();
  const projection = Object.fromEntries(
    [
      'id',
      'modified',
      'version',
      'version_history',
      'release_source_modified',
      'composition_resolution.component_snapshots',
      'composition.component_tracks',
      'content_manifest_id',
      ...TIERS,
    ].map((k) => [k, 1]),
  );
  for (const name of names) {
    if (!name.startsWith('release-track--')) continue;
    tracks.set(name, []);
    for await (const s of db.collection(name).find({}, { projection })) {
      const sk = key(name, s.modified);
      if (s.id !== name || !(s.modified instanceof Date) || snapshots.has(sk))
        unknown.add(`invalid snapshot identity: ${sk}`);
      const row = { ...s, pins: new Set() };
      for (const tier of TIERS) {
        for (const p of s[tier] || []) {
          if (!exact(p)) {
            if (p?.object_modified !== 'latest' || !['staged', 'candidates'].includes(tier))
              unknown.add(`unsupported ${tier} selector: ${sk}`);
            continue;
          }
          const pk = key(p.object_ref, p.object_modified);
          if (pairs.get(pk) === 1) continue;
          row.pins.add(pk);
          if (tier !== 'members') continue;
          if (!findings.has(pk))
            findings.set(pk, {
              object_ref: p.object_ref,
              object_modified: p.object_modified,
              matches: pairs.get(pk) || 0,
              occurrences: [],
              required_by: new Set(),
            });
          findings.get(pk).occurrences.push({ track_id: name, snapshot_modified: s.modified });
        }
        delete row[tier];
      }
      snapshots.set(sk, row);
      tracks.get(name).push(row);
    }
  }
  const todo = [];
  const visited = new Set();
  function requireSnapshot(id, modified) {
    const sk = key(id, modified);
    if (visited.has(sk)) return;
    visited.add(sk);
    const row = snapshots.get(sk);
    if (!row) unknown.add(`unresolved snapshot dependency: ${sk}`);
    else todo.push(row);
  }
  function requireVersion(id, version) {
    const matches = (tracks.get(id) || []).filter((s) => s.version === version && version != null);
    if (matches.length !== 1) unknown.add(`unresolved component version: ${id} ${version}`);
    else requireSnapshot(id, matches[0].modified);
  }
  for (const r of registry) {
    if (!tracks.has(r.track_id)) unknown.add(`missing registered collection: ${r.track_id}`);
    for (const s of tracks.get(r.track_id) || []) requireSnapshot(r.track_id, s.modified);
    for (const tag of r.tagged_releases || []) requireSnapshot(r.track_id, tag.snapshot_modified);
    if (r.latest_snapshot_modified) requireSnapshot(r.track_id, r.latest_snapshot_modified);
  }
  for (const h of headers) {
    if (!['pending', 'active'].includes(h.state))
      unknown.add(`unknown manifest state: ${h.manifest_id}`);
    // The sealing timestamp is provenance. Replay follows manifest_id to entries,
    // whose exact pins are checked independently below, even for pending manifests.
  }
  while (todo.length) {
    const s = todo.pop();
    if (manifests.get(s.content_manifest_id) !== s.id || !manifests.has(s.content_manifest_id))
      unknown.add(`missing managed manifest: ${key(s.id, s.modified)}`);
    for (const pk of s.pins) findings.get(pk)?.required_by.add(`snapshot:${key(s.id, s.modified)}`);
    // Rollback consumes the source of a tagged standard release, not a draft's copied metadata.
    if (s.version != null && s.release_source_modified)
      requireSnapshot(s.id, s.release_source_modified);
    for (const c of s.composition_resolution?.component_snapshots || [])
      requireSnapshot(c.track_id, c.resolved_snapshot_id);
    for (const c of s.composition?.component_tracks || []) {
      if (c.resolution_strategy === 'specific_snapshot') requireSnapshot(c.track_id, c.snapshot);
      else if (c.resolution_strategy === 'specific_version') requireVersion(c.track_id, c.version);
      else if (
        !registered.has(c.track_id) ||
        !['latest_tagged', 'latest_preview', 'latest_draft'].includes(c.resolution_strategy)
      )
        unknown.add(`unresolved dynamic component: ${c.track_id}`);
    }
    for (const h of s.version_history || []) {
      if (h.snapshot_id) requireSnapshot(s.id, h.snapshot_id);
      for (const [id, version] of Object.entries(h.component_versions || {})) {
        if (version != null) requireVersion(id, version);
        else if (!registered.has(id)) unknown.add(`unresolved draft component: ${id}`);
      }
    }
  }
  // Check dependencies on the same content even when they do not point at the orphan snapshot itself.
  for (const f of findings.values()) {
    const p = { object_ref: f.object_ref, object_modified: f.object_modified };
    const nested = (prefix) => ({
      [`${prefix}.object_ref`]: p.object_ref,
      [`${prefix}.object_modified`]: p.object_modified,
    });
    for await (const entry of db
      .collection(ENTRIES)
      .find(
        { $or: [p, nested('source'), nested('target'), { discovered_from: { $elemMatch: p } }] },
        { projection: { manifest_id: 1 } },
      )) {
      if (manifests.has(entry.manifest_id)) f.required_by.add(`manifest:${entry.manifest_id}`);
      else unknown.add(`entry without header: ${entry.manifest_id}`);
    }
    for (const side of ['source', 'target']) {
      if (
        await db
          .collection('relationships')
          .findOne(nested(`workspace.relationship_endpoints.${side}`), { projection: { _id: 1 } })
      )
        f.required_by.add(`relationship.${side}`);
    }
    if (
      await db
        .collection('attackObjects')
        .findOne({ 'stix.x_mitre_contents': { $elemMatch: p } }, { projection: { _id: 1 } })
    )
      f.required_by.add('collection_contents');
  }
  const results = Array.from(findings.values(), (f) => ({
    ...f,
    required_by: [...f.required_by].sort(),
    disposition: f.required_by.size
      ? 'block_required'
      : unknown.size
        ? 'block_indeterminate'
        : 'report_preserve',
  }));
  return {
    scope: 'unresolved_snapshot_member_pairs',
    blocked: !!unknown.size || results.some((f) => f.disposition !== 'report_preserve'),
    uncertainties: [...unknown].sort(),
    findings: results,
  };
}

module.exports = { inspectMemberPinDependencies };
