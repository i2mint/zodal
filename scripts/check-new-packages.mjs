#!/usr/bin/env node
/**
 * A release must not publish a brand-new package by accident (zodal#153).
 *
 * `pnpm -r publish` publishes every non-private workspace package, so a new package
 * goes to npm on the next routine `[publish]` commit. This fails when a non-private
 * package has no version on the registry and the release commit SUBJECT does not
 * carry `[first publish <name>]`. A mention elsewhere does not count: a squash body
 * lists "add @zodal/x" commits. A new package starts `"private": true`.
 *
 * Any registry answer other than "found" or 404 fails the check.
 *
 * Usage: node scripts/check-new-packages.mjs   (reads the subject of HEAD)
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org';

/** True when the release commit subject asks for the first publish of exactly `name`. */
export function allowsFirstPublish(subject, name) {
  return subject.includes(`[first publish ${name}]`);
}

/** Names of the packages this release would publish for the first time without saying so. */
export async function unannouncedNewPackages(names, { subject, isPublished }) {
  const found = [];
  for (const name of names) {
    if (!(await isPublished(name)) && !allowsFirstPublish(subject, name)) found.push(name);
  }
  return found;
}

export async function isPublishedOnNpm(name, { fetch = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const url = `${REGISTRY}/${name.replace('/', '%2F')}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`registry answered ${response.status} for ${name}`);
  return true;
}

/** The names `pnpm -r publish` would ship: every non-private workspace package. */
function publishableNames(root) {
  const listing = execFileSync('pnpm', ['-r', 'ls', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8' });
  const names = JSON.parse(listing).filter((pkg) => !pkg.private).map((pkg) => pkg.name);
  if (!names.length) throw new Error('no publishable workspace packages found');
  return names;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: root, encoding: 'utf8' });
  const names = publishableNames(root);
  const unannounced = await unannouncedNewPackages(names, { subject, isPublished: isPublishedOnNpm });
  if (unannounced.length) {
    console.error(
      `Not on npm yet: ${unannounced.join(', ')}.\n` +
        'Mark each "private": true, or add [first publish <name>] to the subject of the [publish] commit.',
    );
    process.exit(1);
  }
  console.log(`New-package check: ${names.length} publishable package(s), none published by accident.`);
}
