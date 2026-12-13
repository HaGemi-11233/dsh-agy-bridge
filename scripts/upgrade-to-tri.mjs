// Resolve relative to this checkout, independent of the caller's working directory.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(new URL('../../dsh-agy-codex/scripts/upgrade.mjs',import.meta.url));
const child = spawnSync(process.execPath,[entry,...process.argv.slice(2)],{stdio:'inherit',windowsHide:true});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
