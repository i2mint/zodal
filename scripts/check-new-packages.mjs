#!/usr/bin/env node
/**
 * A release must not publish a brand-new package by accident (zodal#153).
 *
 * `pnpm -r publish` publishes every non-private workspace package, so a package
 * added under `packages/` goes to npm on the next routine `[publish]` commit. This
 * fails when a non-private `packages/*` package has no version on the registry and
 * the release commit message does not name it. A new package starts
 * `"private": true`; its first publish removes the flag and names the package in
 * the release commit message.
 *
 * Any registry answer other than "found" or 404 fails the check.
 *
 * Usage: node scripts/check-new-packages.mjs   (reads the message of HEAD)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org';

/** True when `message` names exactly `name` (`@zodal/ui-react` does not name `@zodal/ui`). */
export function namesPackage(message, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w@/-])${escaped}(?![\\w/-]|\\.\\w)`).test(message);
}

/** Names of the packages this release would publish for the first time without saying so. */
export async function unannouncedNewPackages(names, { message, isPublished }) {
  const found = [];
  for (const name of names) {
    if (!(await isPublished(name)) && !namesPackage(message, name)) found.push(name);
  }
  return found;
}

async function isPublishedOnNpm(name) {
  const response = await fetch(`${REGISTRY}/${name.replace('/', '%2F')}`);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`registry answered ${response.status} for ${name}`);
  return true;
}

function publishableNames(packagesDir) {
  return readdirSync(packagesDir)
    .map((dir) => join(packagesDir, dir, 'package.json'))
    .filter(existsSync)
    .map((file) => JSON.parse(readFileSync(file, 'utf8')))
    .filter((pkg) => !pkg.private)
    .map((pkg) => pkg.name);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const message = execFileSync('git', ['log', '-1', '--pretty=%B'], { cwd: root, encoding: 'utf8' });
  const names = publishableNames(join(root, 'packages'));
  const unannounced = await unannouncedNewPackages(names, { message, isPublished: isPublishedOnNpm });
  if (unannounced.length) {
    console.error(
      `Not on npm yet and not named in the release commit message: ${unannounced.join(', ')}.\n` +
        'Mark each "private": true, or name it in the message of the [publish] commit.',
    );
    process.exit(1);
  }
  console.log(`New-package check: ${names.length} publishable package(s), none published by accident.`);
}
