// What Falcon's MATRIX panel uses from matrix-js-sdk. Everything the SDK exports is passed on;
// the crypto (Rust compiled to WebAssembly) is loaded lazily by client.initRustCrypto().
export * from 'matrix-js-sdk';
