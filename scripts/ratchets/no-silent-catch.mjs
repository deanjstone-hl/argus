// A catch block with an empty body swallows the error. Handle it, rethrow it, or say why it is ignored.
export const message = "Handle the error, rethrow it, or log why it is safe to ignore; never an empty catch block.";
export const include = ["scripts/**/*.{ts,mjs,js}", "apps/*/src/**/*.{ts,tsx,mjs,js}"];
export const exclude = ["scripts/**/*.test.ts"];
export const pattern = /catch\s*(\([^)]*\))?\s*\{\s*\}/g;
