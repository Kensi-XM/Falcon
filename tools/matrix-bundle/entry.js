// What Falcon's MATRIX panel uses from matrix-js-sdk. Everything the SDK exports is passed on;
// the crypto (Rust compiled to WebAssembly) is loaded lazily by client.initRustCrypto().
export * from 'matrix-js-sdk';
// Not in the SDK's main export: turning a recovery key ("EsTc ...") or a security phrase into
// the secret storage key (security settings: read older messages, verify this device).
export { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js';
export { deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api/key-passphrase.js';
