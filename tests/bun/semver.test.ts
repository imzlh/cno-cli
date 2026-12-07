import { assertSemverOrder, assertSemverRanges, assertSemverCoercion } from './semver-cases.ts';

Deno.test('bun: semver orders versions and prerelease identifiers', assertSemverOrder);
Deno.test('bun: semver rejects construction and preserves coercion order', assertSemverCoercion);
Deno.test('bun: semver ranges handle npm forms, prereleases and empty alternatives', assertSemverRanges);
