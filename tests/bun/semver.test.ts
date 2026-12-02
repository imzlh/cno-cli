import { assertSemverOrder, assertSemverRanges, assertSemverShapeAndCoercion } from './semver-cases.ts';

Deno.test('bun: semver orders versions and prerelease identifiers', assertSemverOrder);
Deno.test('bun: semver exposes native-like method shape and coercion order', assertSemverShapeAndCoercion);
Deno.test('bun: semver ranges handle npm forms, prereleases and empty alternatives', assertSemverRanges);
