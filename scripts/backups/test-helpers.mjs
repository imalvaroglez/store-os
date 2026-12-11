import { execFileSync, spawnSync } from 'node:child_process';
import { command } from './core.mjs';

const classicKeygenArgsByExecutable = new Map();
export function ageKeygenClassicArgs(keygen = 'age-keygen') {
  if (classicKeygenArgsByExecutable.has(keygen)) return classicKeygenArgsByExecutable.get(keygen);
  const result = spawnSync(keygen, ['--help'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const args = help.includes('-pq=false') ? ['-pq=false'] : [];
  classicKeygenArgsByExecutable.set(keygen, args);
  return args;
}

// The retired backup code validates classic X25519 recipients; age 1.4 defaults to PQ.
export async function createClassicTestIdentity(identityPath) {
  await command('age-keygen', [...ageKeygenClassicArgs(), '-o', identityPath]);
  return {
    identity: identityPath,
    recipient: execFileSync('age-keygen', ['-y', identityPath], { encoding: 'utf8' }).trim(),
  };
}
