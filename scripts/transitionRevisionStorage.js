'use strict';

const { createHash } = require('node:crypto');
const {
  mongo: { MongoClient },
} = require('mongoose');
const { transition } = require('../app/lib/migration/transition-revision-storage');

async function main() {
  const [action = 'preview', confirmation, ...extra] = process.argv.slice(2);
  const { DATABASE_URL: url, AUDIT_DATABASE: name, OFFLINE_BACKUP_VERIFIED: offline } = process.env;
  if (!url || !name || ['admin', 'config', 'local'].includes(name)) {
    throw new Error('Specify a Workbench DATABASE_URL and AUDIT_DATABASE');
  }
  if (!['preview', 'apply', 'rollback'].includes(action) || extra.length) {
    throw new Error('Expected preview, apply TOKEN or rollback TOKEN');
  }
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000, writeConcern: { w: 'majority' } });
  try {
    const db = client.db();
    if (db.databaseName !== name) throw new Error('Database name mismatch');
    const plan = await transition(db);
    const token = (direction) => createHash('sha256')
      .update(JSON.stringify([direction, client.options.hosts.map(String), name, plan.digest]))
      .digest('hex');
    if (action === 'preview') {
      console.log(JSON.stringify({ database: name, ...plan, apply: token('apply'), rollback: token('rollback') }, null, 2));
      return;
    }
    if (offline !== name || confirmation !== token(action)) {
      throw new Error('Offline backup acknowledgement and target-specific preview token required');
    }
    console.log(JSON.stringify(await transition(db, action, plan.digest)));
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  // Driver messages may contain connection details. Do not print the URI.
  console.error(error.name === 'Error' ? error.message : error.name);
  process.exitCode = 1;
});
