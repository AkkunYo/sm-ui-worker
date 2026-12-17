import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const configPath = '.wrangler.generated.jsonc';
const content = fs.readFileSync(configPath, 'utf8');
const databaseId = /"database_id":\s*"([^"]+)"/.exec(content)?.[1] || '';
if (!databaseId || databaseId === 'placeholder-d1-database-id') {
  throw new Error('D1_DATABASE_ID must identify the existing production sm-ui-db before deployment.');
}
console.log(`[validate-deploy-config] Using D1 database ${databaseId}`);

// One-time post-release smoke test. No node credentials or addresses in build logs.
const sql = `
  SELECT count(*) AS healthy
  FROM nodes WHERE desired_state='active' AND status='online'
    AND agent_version='1.14.3-4' AND tcp_congestion_control='bbr'
    AND applied_config_hash=desired_config_hash AND last_apply_error=''
    AND datetime(last_heartbeat_at) >= datetime('now','-90 seconds')
    AND EXISTS (SELECT 1 FROM d1_migrations WHERE name='0010_node_tcp_congestion_control.sql')
`;
const result = JSON.parse(execFileSync('node_modules/.bin/wrangler', [
  'd1', 'execute', 'sm-ui-db', '--config', configPath, '--remote', '--json', '--command', sql
], { encoding: 'utf8' }));
if (result[0].results[0].healthy !== 4) throw new Error('Four healthy upgraded BBR nodes expected.');
