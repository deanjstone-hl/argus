import { describe, expect, it } from 'vitest';
import { isAllowedHost, listenHostFromEnv } from '../src/server/hostGuard.js';

describe('listenHostFromEnv', () => {
  it('listens on loopback when ARGUS_HOST is unset', () => {
    expect(listenHostFromEnv({})).toBe('127.0.0.1');
  });

  it('honours an explicit ARGUS_HOST', () => {
    expect(listenHostFromEnv({ ARGUS_HOST: '192.0.2.10' })).toBe('192.0.2.10');
  });

  it('treats a blank ARGUS_HOST as unset', () => {
    expect(listenHostFromEnv({ ARGUS_HOST: '  ' })).toBe('127.0.0.1');
  });
});

describe('isAllowedHost', () => {
  it('accepts loopback names with or without a port', () => {
    expect(isAllowedHost('localhost:3747', {})).toBe(true);
    expect(isAllowedHost('127.0.0.1:3747', {})).toBe(true);
    expect(isAllowedHost('[::1]:3747', {})).toBe(true);
  });

  it('refuses a rebound DNS name that reaches the loopback listener', () => {
    expect(isAllowedHost('attacker.example:3747', {})).toBe(false);
  });

  it('accepts names listed in ARGUS_ALLOWED_HOSTS only', () => {
    const env = { ARGUS_ALLOWED_HOSTS: 'Engine.Example.net, other.example' };
    expect(isAllowedHost('engine.example.net', env)).toBe(true);
    expect(isAllowedHost('other.example:443', env)).toBe(true);
    expect(isAllowedHost('evil.example', env)).toBe(false);
  });

  it('allows a request with no Host header (HTTP/1.0)', () => {
    expect(isAllowedHost(undefined, {})).toBe(true);
  });
});
