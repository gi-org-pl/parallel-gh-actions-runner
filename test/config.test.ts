import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  ConfigError,
  defaultDindImage,
  defaultRunnerImage,
  parseConfig,
} from '../src/config.ts';

describe('parseConfig', () => {
  it('reads an organization pool and fills in the defaults', () => {
    const config = parseConfig({
      pools: [
        {
          name: 'gi-mini',
          organization: 'gi-org-pl',
          labels: ['gi-mini-arm64'],
          runners: 3,
        },
      ],
    });

    assert.deepEqual(config, {
      runnerImage: defaultRunnerImage,
      dindImage: defaultDindImage,
      actionCache: { enabled: true, maxAgeDays: 30 },
      pools: [
        {
          name: 'gi-mini',
          scope: { kind: 'organization', organization: 'gi-org-pl' },
          runnerGroup: 'Default',
          labels: ['gi-mini-arm64'],
          runners: 3,
        },
      ],
    });
  });

  it('reads a repository pool and custom images', () => {
    const config = parseConfig({
      runnerImage: 'runner:test',
      dindImage: 'docker:dind',
      pools: [
        {
          name: 'api',
          repository: 'gi-org-pl/mypolitics-survey-producer-api',
          labels: ['api', ' arm64 '],
          runners: 1,
        },
      ],
    });

    assert.equal(config.runnerImage, 'runner:test');
    assert.equal(config.dindImage, 'docker:dind');
    assert.deepEqual(config.pools[0].scope, {
      kind: 'repository',
      owner: 'gi-org-pl',
      repo: 'mypolitics-survey-producer-api',
    });
    assert.deepEqual(config.pools[0].labels, ['api', 'arm64']);
  });

  it('reads the action cache settings', () => {
    const config = parseConfig({
      actionCache: { enabled: false, maxAgeDays: 7 },
      pools: [
        {
          name: 'gi-mini',
          organization: 'gi-org-pl',
          labels: ['gi-mini-arm64'],
          runners: 1,
        },
      ],
    });

    assert.deepEqual(config.actionCache, { enabled: false, maxAgeDays: 7 });
  });

  it('rejects invalid action cache settings', () => {
    assert.throws(
      () =>
        parseConfig({
          actionCache: { enabled: 'yes', maxAgeDays: 0, size: 1 },
          pools: [
            {
              name: 'gi-mini',
              organization: 'gi-org-pl',
              labels: ['gi-mini-arm64'],
              runners: 1,
            },
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /actionCache has unknown key "size"/);
        assert.match(
          error.message,
          /actionCache.enabled must be true or false/,
        );
        assert.match(
          error.message,
          /actionCache.maxAgeDays must be an integer between 1 and 365/,
        );
        return true;
      },
    );
  });

  it('reports every problem at once', () => {
    assert.throws(
      () =>
        parseConfig({
          pools: [
            {
              name: 'Bad_Name',
              organization: 'gi-org-pl',
              repository: 'gi-org-pl/api',
              labels: [],
              runners: 0,
              runner: 2,
            },
          ],
          extra: true,
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /unknown key "extra"/);
        assert.match(error.message, /pools\[0\] has unknown key "runner"/);
        assert.match(error.message, /pools\[0\]\.name must be/);
        assert.match(error.message, /either organization or repository/);
        assert.match(error.message, /labels must be a non-empty list/);
        assert.match(
          error.message,
          /runners must be an integer between 1 and 20/,
        );
        return true;
      },
    );
  });

  it('rejects duplicate pool names', () => {
    const pool = {
      name: 'gi-mini',
      organization: 'gi-org-pl',
      labels: ['gi-mini-arm64'],
      runners: 1,
    };

    assert.throws(() => parseConfig({ pools: [pool, pool] }), /used twice/);
  });

  it('rejects a runner group on a repository pool', () => {
    assert.throws(
      () =>
        parseConfig({
          pools: [
            {
              name: 'api',
              repository: 'gi-org-pl/api',
              runnerGroup: 'Default',
              labels: ['api'],
              runners: 1,
            },
          ],
        }),
      /runnerGroup applies only to organization pools/,
    );
  });

  it('rejects a config without pools', () => {
    assert.throws(() => parseConfig({}), /pools must be a non-empty list/);
    assert.throws(() => parseConfig('pools'), /expected a YAML mapping/);
  });
});
