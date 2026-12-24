import {afterEach, describe, expect, it, vi} from 'vitest';
import {debugEnabled, log} from '../src/log.js';

describe('log.debug', () => {
  const original = process.env.ROSE_NODE_DEBUG;
  const originalDebug = process.env.DEBUG;

  afterEach(() => {
    if (original === undefined) delete process.env.ROSE_NODE_DEBUG;
    else process.env.ROSE_NODE_DEBUG = original;
    if (originalDebug === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = originalDebug;
    vi.restoreAllMocks();
  });

  it('stays quiet unless ROSE_NODE_DEBUG is 1', () => {
    delete process.env.ROSE_NODE_DEBUG;
    process.env.DEBUG = '1';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(debugEnabled()).toBe(false);
    log.debug('hidden');
    expect(spy).not.toHaveBeenCalled();
  });

  it('prints when ROSE_NODE_DEBUG is 1', () => {
    process.env.ROSE_NODE_DEBUG = '1';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(debugEnabled()).toBe(true);
    log.debug('visible');
    expect(spy).toHaveBeenCalledOnce();
    expect(String(spy.mock.calls[0]?.[0])).toContain('DEBUG');
    expect(String(spy.mock.calls[0]?.[0])).toContain('visible');
  });
});
