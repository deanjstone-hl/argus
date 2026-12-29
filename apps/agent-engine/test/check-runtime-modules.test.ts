// check-runtime-modules.mjs (argus#458): the runtime node_modules must hold only
// what the production dependencies declare. Anything else at the top level is a
// leftover from an earlier install (for example an npm-era vite) and fails the deploy.
import { describe, expect, it } from 'vitest';
import { findLeftoverModules } from '../scripts/check-runtime-modules.mjs';

describe('findLeftoverModules (argus#458)', () => {
  it('reports a top-level package that no production dependency declares', () => {
    const leftovers = findLeftoverModules(['hono', 'vite', 'rolldown', '.pnpm', '.modules.yaml'], ['hono']);

    expect(leftovers).toEqual(['rolldown', 'vite']);
  });

  it('accepts pnpm metadata entries, which start with a dot', () => {
    const leftovers = findLeftoverModules(['.pnpm', '.modules.yaml', '.bin', 'hono'], ['hono']);

    expect(leftovers).toEqual([]);
  });

  it('accepts a scoped package whose scope holds a declared dependency', () => {
    const leftovers = findLeftoverModules(['@anthropic-ai', 'hono'], ['@anthropic-ai/sdk', 'hono']);

    expect(leftovers).toEqual([]);
  });

  it('reports a scope that no declared dependency uses', () => {
    const leftovers = findLeftoverModules(['@types', 'hono'], ['hono']);

    expect(leftovers).toEqual(['@types']);
  });
});
