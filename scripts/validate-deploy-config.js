import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const configPath = '.wrangler.generated.jsonc';
const content = fs.readFileSync(configPath, 'utf8');
const databaseId = /"database_id":\s*"([^"]+)"/.exec(content)?.[1] || '';
if (!databaseId || databaseId === 'placeholder-d1-database-id') {
  throw new Error('D1_DATABASE_ID must identify the existing production sm-ui-db before deployment.');
}
console.log(`[validate-deploy-config] Using D1 database ${databaseId}`);

// One-time release gate for the production Workers Builds deployment.
if (process.env.WORKERS_CI === '1' && process.env.WORKERS_CI_BRANCH === 'main' &&
    createHash('sha256').update(databaseId).digest('hex') === '4eef2e5bbb455f25e9c10a6dcfb65d269705277cba0779362fec033068605596') {
  const wrangler = 'node_modules/.bin/wrangler';
  const target = ['sm-ui-db', '--config', configPath, '--remote'];
  const query = sql => JSON.parse(execFileSync(wrangler, [
    'd1', 'execute', ...target, '--json', '--command', sql
  ], { encoding: 'utf8' }))[0].results;
  const migration = '0010_node_tcp_congestion_control.sql';
  const applied = new Set(query('SELECT name FROM d1_migrations').map(row => row.name));
  const pending = fs.readdirSync('migrations').filter(name => name.endsWith('.sql') && !applied.has(name));
  if (pending.length === 1 && pending[0] === migration && applied.size === 9) {
    execFileSync(wrangler, ['d1', 'migrations', 'apply', ...target], { stdio: 'inherit' });
  }
  if (query("SELECT name FROM d1_migrations WHERE name = '0010_node_tcp_congestion_control.sql'").length !== 1) {
    throw new Error('Expected only migration 0010 to be pending.');
  }
  query('SELECT tcp_congestion_control FROM nodes LIMIT 0');
  console.log('Verified D1 migration 0010.');
}
