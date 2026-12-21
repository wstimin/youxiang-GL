'use strict';

const { authenticator } = require('otplib');

const { TOTP_PERIOD, normalizeSecret, parseTotpInput } = require('../public/totp-tools');

function generateTotp(secret, nowMs = Date.now()) {
  const instance = authenticator.clone();
  // Use the decoded bytes unchanged, including for shorter Base32 inputs.
  instance.options = { epoch: nowMs, step: TOTP_PERIOD, digits: 6, algorithm: 'sha1',
    createHmacKey: (_algorithm, decodedHex) => decodedHex };
  const code = instance.generate(normalizeSecret(secret));
  const elapsed = Math.floor(nowMs / 1000) % TOTP_PERIOD;
  return {
    code,
    period: TOTP_PERIOD,
    remaining: TOTP_PERIOD - elapsed,
    generatedAt: new Date(nowMs).toISOString()
  };
}

module.exports = { TOTP_PERIOD, normalizeSecret, parseTotpInput, generateTotp };
