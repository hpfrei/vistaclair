// Per-app encrypted secrets (.secrets.enc via core's secretStore) — the
// `secrets` capability (secrets.get/set).

const path = require('path');
const { core } = require('./core-services');

function secretsPath(appDir) {
  return path.join(appDir, '.secrets.enc');
}

function readSecrets(appDir) {
  return core.secretStore.readSecretFile(secretsPath(appDir), require('./app-manager').APPS_DIR, { fallback: {} });
}

function writeSecrets(appDir, secrets) {
  core.secretStore.writeSecretFile(secretsPath(appDir), secrets, require('./app-manager').APPS_DIR);
}

// secrets.get: a key → its value (null when unset); no key → the list of names.
function get(appDir, key) {
  const secrets = readSecrets(appDir);
  if (!key) return Object.keys(secrets);
  return Object.prototype.hasOwnProperty.call(secrets, key) ? (secrets[key] ?? null) : null;
}

// ctx.secrets.has: own key present (a stored null never exists — set(null) deletes).
function has(appDir, key) {
  if (typeof key !== 'string' || !key) return false;
  return Object.prototype.hasOwnProperty.call(readSecrets(appDir), key);
}

// The ctx surface's key check (the Bridge path keeps its older, looser one).
function assertKey(key) {
  if (typeof key !== 'string' || !key || key === '__proto__') throw new Error('secrets: key must be a non-empty string');
}

// secrets.set: null/undefined value deletes the key.
function set(appDir, key, value) {
  if (!key) throw new Error('No key provided');
  if (key === '__proto__') throw new Error('secrets: invalid key');
  const secrets = readSecrets(appDir);
  if (value === null || value === undefined) {
    delete secrets[key];
  } else {
    secrets[key] = value;
  }
  writeSecrets(appDir, secrets);
  return true;
}

module.exports = { secretsPath, readSecrets, writeSecrets, get, set, has, assertKey };
