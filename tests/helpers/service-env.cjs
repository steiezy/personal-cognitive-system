"use strict";

// Shared child-process environment builder for tests that start local.mjs.
// Inherited storage, reverse-proxy identity, service paths, port and proxy
// settings must never leak into a test service; callers add only the explicit
// temporary directory, port and deliberate (including invalid) configuration
// for that test case.

const BLOCKED_EXACT = new Set([
  "PORT",
  "PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE"
]);

const BLOCKED_PATTERNS = [
  /^JOURNAL_/i,
  /^SHIJI_/i,
  /^[A-Z0-9_]*_PROXY$/i
];

function isInheritedServiceEnvKey(key) {
  if (typeof key !== "string" || !key) return false;
  if (BLOCKED_EXACT.has(key.toUpperCase())) return true;
  return BLOCKED_PATTERNS.some(pattern => pattern.test(key));
}

function createServiceEnv(overrides = {}, baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined || isInheritedServiceEnvKey(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) {
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
      }
      continue;
    }
    for (const existing of Object.keys(env)) {
      if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    }
    env[key] = String(value);
  }
  return env;
}

exports.createServiceEnv = createServiceEnv;
exports.isInheritedServiceEnvKey = isInheritedServiceEnvKey;
