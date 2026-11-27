import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

// Features are isolated: dependencies are declared (manifest.json dependsOn) and load first under their own name,
// BLAST_FEATURES is honoured for them, and a registration from another feature's folder is refused.
const env = prepareEnv({ featuresDir: path.join(REPO, 'test', 'fixtures', 'isolation'), features: '' });
after(env.cleanup);
const { loaded } = await bootTest(env);
const reg = await import('../src/core/registry.ts');
const features = await import('../src/core/features.ts');

const byName = Object.fromEntries(loaded.map((f) => [f.name, f]));
const owner = (p: string) => reg.ownerOf(reg.routes().find((r) => r.path.test(p))!);

test('a declared dependency loads first, under its own name; the dependent registers only its own things', () => {
  assert.equal(byName['zz-base'].ok, true);
  assert.deepEqual(byName['zz-base'].registered, { routes: 1 });
  assert.equal(byName['bb-declared'].ok, true);
  assert.deepEqual(byName['bb-declared'].dependsOn, ['zz-base']);
  assert.deepEqual(byName['bb-declared'].registered, { routes: 1 });
  assert.equal(owner('/api/zz-base/ping'), 'feature:zz-base');
  assert.equal(owner('/api/bb-declared/ping'), 'feature:bb-declared');
  assert.deepEqual(
    loaded.map((f) => f.name),
    ['aa-undeclared', 'bb-declared', 'cc-cycle-a', 'cc-cycle-b', 'dd-missing', 'yy-victim', 'zz-base'],
    'reported in name order',
  );
});

test("importing another feature's registering module without declaring it is refused, loudly, for both", () => {
  assert.equal(byName['aa-undeclared'].ok, false);
  assert.match(byName['aa-undeclared'].error ?? '', /registered from feature "yy-victim"'s folder while "aa-undeclared" loads.*dependsOn/);
  assert.equal(byName['yy-victim'].ok, false, 'never silently attributed to aa-undeclared');
  assert.ok(!reg.routes().some((r) => r.path.test('/api/yy-victim/ping') || r.path.test('/api/aa-undeclared/ping')));
});

test('dependency cycles and missing dependencies fail the features that have them', () => {
  assert.match(byName['cc-cycle-a'].error ?? '', /depends on "cc-cycle-b", which failed to load/);
  assert.match(byName['cc-cycle-b'].error ?? '', /depends on "cc-cycle-a", which depends back on it \(a cycle\)/);
  assert.match(byName['dd-missing'].error ?? '', /depends on "nope", which .* does not have/);
  assert.ok(features.loadedFeatures().filter((f) => !f.ok).length >= 5);
});

test('BLAST_FEATURES is honoured for dependencies: an excluded dependency is not loaded behind its back', async () => {
  const out = await features.loadFeatures({ dir: path.join(REPO, 'test', 'fixtures', 'isolation-excluded'), only: ['ee-dependent'] });
  assert.equal(out.length, 1);
  assert.equal(out[0].ok, false);
  assert.match(out[0].error ?? '', /depends on "ee-base", which BLAST_FEATURES does not enable/);
  assert.ok(!reg.routes().some((r) => r.path.test('/api/ee-base/ping')));
});
