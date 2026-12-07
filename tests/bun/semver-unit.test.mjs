import { test } from 'node:test';
import { assertSemverOrder, assertSemverRanges, assertSemverCoercion } from './semver-cases.ts';

test('semver ordering handles prerelease, build, and partial versions', assertSemverOrder);
test('semver methods reject construction and preserve coercion exceptions', assertSemverCoercion);
test('semver ranges handle common npm range forms and prereleases', assertSemverRanges);
