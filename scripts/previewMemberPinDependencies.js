'use strict';

const {
  mongo: { MongoClient },
} = require('mongoose');
const { inspectMemberPinDependencies } = require('../app/lib/migration/member-pin-dependencies');

async function main() {
  if (!process.env.DATABASE_URL || !process.env.AUDIT_DATABASE)
    throw new Error('Explicit DATABASE_URL and AUDIT_DATABASE required');
  const client = new MongoClient(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 5000 });
  try {
    const db = client.db();
    if (db.databaseName !== process.env.AUDIT_DATABASE) throw new Error('Database name mismatch');
    const report = await inspectMemberPinDependencies(db);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.blocked) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`Dependency scan did not finish (${err.name}); do not proceed with cutover.`);
  process.exitCode = 1;
});
