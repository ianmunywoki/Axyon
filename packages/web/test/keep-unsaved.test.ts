import { describe, expect, it } from 'vitest';
import { keepUnsaved } from '../lib/keepUnsaved';

describe('a form when what is saved changes under it', () => {
  const saved = { primary: '#111111', warmth: 2, logo: null as string | null };
  it('keeps what the person changed, and takes the rest', () => {
    expect(keepUnsaved({ ...saved, primary: '#abcdef' }, saved, { ...saved, logo: 'v2' })).toEqual({ primary: '#abcdef', warmth: 2, logo: 'v2' });
  });
  it('follows what was saved when nothing was changed', () => {
    expect(keepUnsaved(saved, saved, { primary: '#222222', warmth: 3, logo: 'v2' })).toEqual({ primary: '#222222', warmth: 3, logo: 'v2' });
  });
});
