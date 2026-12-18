import { describe, expect, it } from 'vitest';
import { LoopDetector } from '../../src/app/agent/LoopDetector.js';
import { toolError, toolOk } from '../../src/app/contract/tools.js';

const limits = { sameCall: 3, sameError: 3, noProgress: 3 };
const call = (name: string, args: object) => ({ id: 'c', name, arguments: JSON.stringify(args) });

describe('LoopDetector', () => {
  it('stops the same call with the same arguments, whatever the key order', () => {
    const d = new LoopDetector(limits);
    d.beforeCall(call('read_file', { path: 'a', startLine: 1 }));
    d.beforeCall(call('read_file', { startLine: 1, path: 'a' }));
    expect(() => d.beforeCall(call('read_file', { path: 'a', startLine: 1 }))).toThrow(
      expect.objectContaining({ rule: 'same_call' }),
    );
  });

  it('does not count reading a file again after a change', () => {
    const d = new LoopDetector(limits);
    const read = call('read_file', { path: 'a' });
    const rounds = () => {
      for (let i = 0; i < 5; i++) {
        d.beforeCall(read);
        d.afterCall(read, toolOk('...'), false);
        const edit = call('edit_file', { path: 'a', oldText: `x${i}`, newText: 'y' });
        d.beforeCall(edit);
        d.afterCall(edit, toolOk('edited'), true);
      }
    };
    expect(rounds).not.toThrow();
  });

  it('stops the same error several times in a row, and a success resets it', () => {
    const d = new LoopDetector(limits);
    const c = call('edit_file', {});
    const err = toolError('not_found', 'oldText does not appear');
    d.afterCall(c, err, true);
    d.afterCall(c, err, true);
    d.afterCall(c, toolOk('ok'), true);
    d.afterCall(c, err, true);
    d.afterCall(c, err, true);
    expect(() => d.afterCall(c, err, true)).toThrow(expect.objectContaining({ rule: 'same_error' }));
  });

  it('counts reading or searching something new as progress, so exploring is not a loop', () => {
    const d = new LoopDetector(limits);
    const explore = () => {
      for (let i = 0; i < 10; i++) {
        d.startRound();
        const c = call('read_file', { path: `file-${i}.ts` });
        d.beforeCall(c);
        d.afterCall(c, toolOk('...'), false);
      }
    };
    expect(explore).not.toThrow();
  });

  it('stops after rounds with nothing new; a change or a new validation result is progress', () => {
    const d = new LoopDetector({ ...limits, sameCall: 10 });
    const read = (path: string) => {
      const c = call('read_file', { path });
      d.beforeCall(c);
      d.afterCall(c, toolOk('...'), false);
    };
    d.startRound();
    read('a');
    d.startRound();
    read('a');
    d.validationResult('check', false, 'error 1');
    d.startRound();
    d.validationResult('check', false, 'error 1');
    d.startRound();
    read('a');
    d.startRound();
    read('a');
    expect(() => d.startRound()).toThrow(expect.objectContaining({ rule: 'no_progress' }));
  });
});
