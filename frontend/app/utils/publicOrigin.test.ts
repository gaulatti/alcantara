import { describe, expect, it, vi } from 'vitest';
import { PRODUCTION_ORIGIN, publicOrigin } from './publicOrigin';

describe('publicOrigin', () => {
  it('keeps the page origin on the web, development included', () => {
    expect(publicOrigin('https://alcantara.gaulatti.com', undefined)).toBe('https://alcantara.gaulatti.com');
    expect(publicOrigin('http://localhost:5173', undefined)).toBe('http://localhost:5173');
  });

  it('never gives a desktop-pilot origin to a guest', () => {
    expect(publicOrigin('tauri://localhost', 'https://alcantara.example.test')).toBe('https://alcantara.example.test');
    expect(publicOrigin('tauri://localhost', undefined)).toBe(PRODUCTION_ORIGIN);
  });

  it('ignores a configured address that is local or not a bare origin', () => {
    expect(publicOrigin('tauri://localhost', 'http://localhost:5173')).toBe(PRODUCTION_ORIGIN);
    expect(publicOrigin('tauri://localhost', 'https://alcantara.example.test/calls')).toBe(PRODUCTION_ORIGIN);
    expect(publicOrigin('tauri://localhost', '')).toBe(PRODUCTION_ORIGIN);
  });
});

it('has no page origin to read while rendering on a server', () => {
  vi.stubGlobal('window', undefined);
  try {
    expect(publicOrigin()).toBe(PRODUCTION_ORIGIN);
  } finally {
    vi.unstubAllGlobals();
  }
});
