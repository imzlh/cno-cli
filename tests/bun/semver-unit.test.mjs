import { test } from 'node:test';
import { assertSemverOrder, assertSemverRanges, assertSemverShapeAndCoercion } from './semver-cases.ts';

test('semver ordering handles prerelease, build, and partial versions', assertSemverOrder);
test('semver methods match Bun shape and preserve coercion exceptions', assertSemverShapeAndCoercion);
test('semver ranges handle common npm range forms and prereleases', assertSemverRanges);
