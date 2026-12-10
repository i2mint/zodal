import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs script, no types
import { namesPackage, unannouncedNewPackages } from '../../scripts/check-new-packages.mjs';

const onNpm = new Set(['@zodal/core', '@zodal/ui']);
const isPublished = async (name: string) => onNpm.has(name);

describe('release guard for new packages (zodal#153)', () => {
  const names = ['@zodal/core', '@zodal/ui', '@zodal/ui-react'];

  it('stops a never-published package the release commit does not name', async () => {
    const message = 'Release v0.3.0 [publish]\n\nBumps @zodal/ui.';
    expect(await unannouncedNewPackages(names, { message, isPublished })).toEqual(['@zodal/ui-react']);
  });

  it('lets a deliberate first publish through', async () => {
    const message = 'Release v0.3.0 [publish]\n\nFirst publish of @zodal/ui-react.';
    expect(await unannouncedNewPackages(names, { message, isPublished })).toEqual([]);
  });

  it('matches the exact package name only', () => {
    expect(namesPackage('ships @zodal/ui-react', '@zodal/ui')).toBe(false);
    expect(namesPackage('ships @zodal/ui.', '@zodal/ui')).toBe(true);
    expect(namesPackage('ships (@zodal/ui)', '@zodal/ui')).toBe(true);
  });

  it('fails closed when the registry cannot be read', async () => {
    const broken = async () => {
      throw new Error('registry answered 503');
    };
    await expect(unannouncedNewPackages(names, { message: '', isPublished: broken })).rejects.toThrow('503');
  });
});
