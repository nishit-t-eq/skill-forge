import { describe, expect, it } from 'vitest';
import { passwordProblems } from './index';

describe('passwordProblems', () => {
  it('accepts a long passphrase', () => {
    expect(passwordProblems('river lantern copper ninety', 'ravi@skillforge.test')).toEqual([]);
  });

  it('asks for length, refuses common passwords and the email name', () => {
    expect(passwordProblems('short')).toEqual(['Use at least 12 characters.']);
    expect(passwordProblems('Password1234')).toContain('This password is too easy to guess. Try a few unrelated words.');
    expect(passwordProblems('zzzzzzzzzzzz')).toContain('This password is too easy to guess. Try a few unrelated words.');
    expect(passwordProblems('ravi-garden-lamp', 'ravi@skillforge.test')).toEqual(['Do not use your email name in the password.']);
  });
});
