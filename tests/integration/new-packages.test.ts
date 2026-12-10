import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs script, no types
import { isPublishedOnNpm, unannouncedNewPackages } from '../../scripts/check-new-packages.mjs';

const onNpm = new Set(['@zodal/core', '@zodal/ui']);
const isPublished = async (name: string) => onNpm.has(name);

describe('release guard for new packages (zodal#153)', () => {
  const names = ['@zodal/core', '@zodal/ui', '@zodal/ui-react'];

  const blocked = async (subject: string) => unannouncedNewPackages(names, { subject, isPublished });

  it('stops a never-published package, even one the subject merely mentions', async () => {
    expect(await blocked('Release v0.3.0 [publish]')).toEqual(['@zodal/ui-react']);
    expect(await blocked('Add @zodal/ui-react, still private [publish]')).toEqual(['@zodal/ui-react']);
  });

  it('lets a deliberate first publish through, by exact name', async () => {
    expect(await blocked('Release [publish] [first publish @zodal/ui-react]')).toEqual([]);
    expect(await blocked('Release [publish] [first publish @zodal/ui]')).toEqual(['@zodal/ui-react']);
  });

  it('reads 200 and 404 from the registry and fails closed on anything else', async () => {
    const answering = (status: number) => ({
      fetch: async (url: string) => {
        expect(url).toBe('https://registry.npmjs.org/@zodal%2Fx');
        return { status, ok: status < 300 };
      },
    });
    expect(await isPublishedOnNpm('@zodal/x', answering(200))).toBe(true);
    expect(await isPublishedOnNpm('@zodal/x', answering(404))).toBe(false);
    await expect(isPublishedOnNpm('@zodal/x', answering(503))).rejects.toThrow('503');
  });
});
