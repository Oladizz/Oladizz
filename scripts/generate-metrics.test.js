const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  validateUsername,
  fetchPaginatedRepos,
  fetchAccountData,
  buildMetrics,
  escapeXml,
  formatUtcDate,
  renderProofBarSvg,
  generateMetrics,
} = require('./generate-metrics');

function makeUser(overrides = {}) {
  return {
    login: 'Oladizz',
    name: 'Oladizz',
    avatar_url: 'https://avatars.githubusercontent.com/u/183990549?v=4',
    bio: 'Full stack blockchain developer',
    location: 'Nigeria',
    public_repos: 2,
    followers: 6,
    following: 3,
    html_url: 'https://github.com/Oladizz',
    ...overrides,
  };
}

function makeRepo(name, overrides = {}) {
  return {
    name,
    private: false,
    description: `${name} description`,
    html_url: `https://github.com/Oladizz/${name}`,
    stargazers_count: 1,
    forks_count: 0,
    watchers_count: 1,
    open_issues_count: 0,
    language: 'TypeScript',
    topics: [],
    updated_at: '2026-12-01T00:00:00Z',
    created_at: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function httpError(statusCode, message) {
  const err = new Error(`HTTP ${statusCode}: ${message}`);
  err.statusCode = statusCode;
  return err;
}

function createLogger() {
  return {
    logs: [],
    warns: [],
    errors: [],
    log(...args) { this.logs.push(args.join(' ')); },
    warn(...args) { this.warns.push(args.join(' ')); },
    error(...args) { this.errors.push(args.join(' ')); },
  };
}

test('valid GITHUB_PAT fetches /user and /user/repos, counts private repos, and hides them from top_repositories', async () => {
  const calls = [];
  const logger = createLogger();
  const publicRepoLow = makeRepo('pub-low', { stargazers_count: 2, forks_count: 1, watchers_count: 2, open_issues_count: 1, language: 'JavaScript' });
  const publicRepoHigh = makeRepo('pub-high', { stargazers_count: 10, forks_count: 3, watchers_count: 10, open_issues_count: 2, language: 'TypeScript' });
  const privateRepo = makeRepo('secret-repo', { private: true, stargazers_count: 99, forks_count: 5, watchers_count: 99, open_issues_count: 4, language: 'Python' });
  const repos = [publicRepoLow, privateRepo, publicRepoHigh];

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/user') {
      return makeUser({ public_repos: 2 });
    }
    if (url === 'https://api.github.com/user/repos?per_page=100&sort=updated&direction=desc&page=1') {
      return repos;
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat: 'pat-secret-token',
    githubToken: 'gh-builtin-token',
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'authenticated');
  assert.deepEqual(calls, [
    { url: 'https://api.github.com/user', token: 'pat-secret-token' },
    { url: 'https://api.github.com/user/repos?per_page=100&sort=updated&direction=desc&page=1', token: 'pat-secret-token' },
  ]);

  const originalOrder = repos.map(r => r.name);
  const metrics = buildMetrics(result.userData, result.allRepos);

  // Must not mutate input array
  assert.deepEqual(repos.map(r => r.name), originalOrder);

  // Counts include both public and private repos
  assert.equal(metrics.statistics.total_repositories, 3);
  assert.equal(metrics.statistics.public_repositories, 2);
  assert.equal(metrics.statistics.private_repositories, 1);
  assert.equal(metrics.statistics.total_stars, 111);
  assert.equal(metrics.statistics.total_forks, 9);
  assert.equal(metrics.statistics.total_watchers, 111);
  assert.equal(metrics.statistics.total_issues, 7);
  assert.equal(metrics.statistics.total_languages, 3);
  assert.deepEqual(metrics.languages, { JavaScript: 1, Python: 1, TypeScript: 1 });

  // top_repositories MUST exclude private repos
  assert.deepEqual(metrics.top_repositories.map(r => r.name), ['pub-high', 'pub-low']);
  assert.equal(metrics.top_repositories.some(r => r.name === 'secret-repo'), false);
});

test('expired GITHUB_PAT (HTTP 401 on /user) falls back to public endpoints with GITHUB_TOKEN without leaking tokens', async () => {
  const calls = [];
  const logger = createLogger();
  const pat = 'ghp_SUPER_SECRET_EXPIRED_PAT';
  const ghToken = 'ghs_BUILTIN_ACTIONS_TOKEN';

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/user') {
      throw httpError(401, 'Bad credentials');
    }
    if (url === 'https://api.github.com/users/Oladizz') {
      return makeUser();
    }
    if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
      return [makeRepo('public-one')];
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat,
    githubToken: ghToken,
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'public');
  assert.deepEqual(calls, [
    { url: 'https://api.github.com/user', token: pat },
    { url: 'https://api.github.com/users/Oladizz', token: ghToken },
    { url: 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1', token: ghToken },
  ]);

  const allLogs = [...logger.logs, ...logger.warns, ...logger.errors].join('\n');
  assert.match(allLogs, /401/);
  assert.equal(allLogs.includes(pat), false);
  assert.equal(allLogs.includes(ghToken), false);

  const metrics = buildMetrics(result.userData, result.allRepos);
  assert.equal(metrics.statistics.private_repositories, 0);
  assert.equal(metrics.statistics.public_repositories, 1);
  assert.equal(metrics.statistics.total_repositories, 1);
});

test('expired GITHUB_PAT (HTTP 401 on /user/repos) falls back to public endpoints with GITHUB_TOKEN', async () => {
  const calls = [];
  const logger = createLogger();

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/user') {
      return makeUser();
    }
    if (url === 'https://api.github.com/user/repos?per_page=100&sort=updated&direction=desc&page=1') {
      throw httpError(401, 'Bad credentials');
    }
    if (url === 'https://api.github.com/users/Oladizz') {
      return makeUser();
    }
    if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
      return [makeRepo('public-fallback')];
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat: 'expired-pat',
    githubToken: 'builtin-token',
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'public');
  assert.equal(result.allRepos.length, 1);
  assert.equal(result.allRepos[0].name, 'public-fallback');
  assert.equal(calls.length, 4);
});

test('unprivileged GITHUB_PAT (HTTP 403) falls back to public endpoints with GITHUB_TOKEN', async () => {
  const calls = [];
  const logger = createLogger();

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/user') {
      throw httpError(403, 'Resource not accessible by integration');
    }
    if (url === 'https://api.github.com/users/Oladizz') {
      return makeUser();
    }
    if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
      return [makeRepo('pub-repo')];
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat: 'unprivileged-pat',
    githubToken: 'builtin-token',
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'public');
  assert.equal(result.allRepos[0].name, 'pub-repo');
  assert.equal(calls.length, 3);
});

test('no GITHUB_PAT skips /user and fetches public endpoints directly with GITHUB_TOKEN', async () => {
  const calls = [];
  const logger = createLogger();

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/users/Oladizz') {
      return makeUser();
    }
    if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
      return [makeRepo('public-only')];
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat: '',
    githubToken: 'builtin-token',
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'public');
  assert.deepEqual(calls, [
    { url: 'https://api.github.com/users/Oladizz', token: 'builtin-token' },
    { url: 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1', token: 'builtin-token' },
  ]);
});

test('same token in GITHUB_PAT and GITHUB_TOKEN uses public endpoints directly', async () => {
  const calls = [];
  const logger = createLogger();

  const requestFn = async (url, token) => {
    calls.push({ url, token });
    if (url === 'https://api.github.com/users/Oladizz') {
      return makeUser();
    }
    if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
      return [makeRepo('same-token-repo')];
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchAccountData({
    pat: 'same-token',
    githubToken: 'same-token',
    username: 'Oladizz',
    requestFn,
    logger,
  });

  assert.equal(result.mode, 'public');
  assert.deepEqual(calls, [
    { url: 'https://api.github.com/users/Oladizz', token: 'same-token' },
    { url: 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1', token: 'same-token' },
  ]);
});

test('fetchPaginatedRepos stops after partial page without requesting page 3', async () => {
  const pagesRequested = [];
  const page1 = Array.from({ length: 100 }, (_, i) => makeRepo(`repo-${i}`));
  const page2 = [makeRepo('repo-100'), makeRepo('repo-101')];

  const requestFn = async (url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    pagesRequested.push(page);
    if (page === 1) return page1;
    if (page === 2) return page2;
    throw new Error(`Should not fetch page ${page}`);
  };

  const repos = await fetchPaginatedRepos(
    'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc',
    'tok',
    requestFn
  );

  assert.equal(repos.length, 102);
  assert.deepEqual(pagesRequested, [1, 2]);
});

test('fetchPaginatedRepos stops after empty page following exact 100-item page', async () => {
  const pagesRequested = [];
  const page1 = Array.from({ length: 100 }, (_, i) => makeRepo(`repo-${i}`));

  const requestFn = async (url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    pagesRequested.push(page);
    if (page === 1) return page1;
    if (page === 2) return [];
    throw new Error(`Should not fetch page ${page}`);
  };

  const repos = await fetchPaginatedRepos(
    'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc',
    'tok',
    requestFn
  );

  assert.equal(repos.length, 100);
  assert.deepEqual(pagesRequested, [1, 2]);
});

test('throws clear error when neither GITHUB_PAT nor GITHUB_TOKEN is set', async () => {
  await assert.rejects(
    () => fetchAccountData({ pat: '   ', githubToken: '', username: 'Oladizz', requestFn: async () => ({}) }),
    /Neither GITHUB_PAT nor GITHUB_TOKEN environment variable is set/
  );
});

test('does not silently fall back on non-auth HTTP 500 error in PAT mode', async () => {
  const calls = [];
  const requestFn = async (url) => {
    calls.push(url);
    throw httpError(500, 'Internal Server Error');
  };

  await assert.rejects(
    () => fetchAccountData({
      pat: 'valid-pat',
      githubToken: 'builtin-token',
      username: 'Oladizz',
      requestFn,
      logger: createLogger(),
    }),
    (err) => err.statusCode === 500 && /HTTP 500/.test(err.message)
  );
  assert.deepEqual(calls, ['https://api.github.com/user']);
});

test('throws clear error when GITHUB_PAT returns 401 and no GITHUB_TOKEN is provided', async () => {
  const calls = [];
  const requestFn = async (url) => {
    calls.push(url);
    throw httpError(401, 'Bad credentials');
  };

  await assert.rejects(
    () => fetchAccountData({
      pat: 'expired-pat',
      githubToken: '',
      username: 'Oladizz',
      requestFn,
      logger: createLogger(),
    }),
    (err) => err.statusCode === 401 && /HTTP 401/.test(err.message)
  );
  assert.deepEqual(calls, ['https://api.github.com/user']);
});

test('validateUsername rejects invalid GitHub usernames', () => {
  assert.throws(() => validateUsername('../evil'), /Invalid GitHub username/);
  assert.throws(() => validateUsername('foo/bar'), /Invalid GitHub username/);
  assert.throws(() => validateUsername('-leading'), /Invalid GitHub username/);
  assert.throws(() => validateUsername(''), /Invalid GitHub username/);
  assert.equal(validateUsername('Oladizz'), 'Oladizz');
  assert.equal(validateUsername('user-name-1'), 'user-name-1');
});

test('buildMetrics preserves exact schema expected by account-metrics-github-actions.html', () => {
  const userData = makeUser({ name: null, bio: null, location: null });
  const repos = Array.from({ length: 12 }, (_, i) =>
    makeRepo(`repo-${i}`, {
      stargazers_count: i,
      description: i === 0 ? null : `Desc ${i}`,
      topics: i === 11 ? ['web3'] : undefined,
    })
  );
  const metrics = buildMetrics(userData, repos);

  assert.equal(typeof metrics.generated_at, 'string');
  assert.equal(metrics.user.name, 'Oladizz');
  assert.equal(metrics.user.bio, 'No bio');
  assert.equal(metrics.user.location, 'Not specified');
  assert.equal(metrics.user.profile_url, 'https://github.com/Oladizz');
  assert.equal(metrics.top_repositories.length, 10);
  assert.equal(metrics.top_repositories[0].name, 'repo-11');
  assert.deepEqual(metrics.top_repositories[0].topics, ['web3']);
  assert.deepEqual(metrics.top_repositories[1].topics, []);
  assert.deepEqual(Object.keys(metrics.top_repositories[0]), [
    'name',
    'description',
    'url',
    'stars',
    'forks',
    'watchers',
    'language',
    'topics',
    'updated_at',
    'created_at',
  ]);
});

test('escapeXml escapes &, <, >, double and single quotes', () => {
  assert.equal(escapeXml('A & B <tag> "hi" \'yo\''), 'A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;yo&apos;');
  assert.equal(escapeXml('C#'), 'C#');
  assert.equal(escapeXml(null), '');
});

test('formatUtcDate formats ISO timestamps in UTC and falls back on invalid dates', () => {
  assert.equal(formatUtcDate('2027-01-02T06:36:51.404Z'), 'Jan 2, 2027');
  assert.equal(formatUtcDate('not-a-date'), 'Today');
  assert.equal(formatUtcDate(''), 'Today');
});

test('renderProofBarSvg renders dark and light SVGs with counts, languages, escaping, and no private names', () => {
  const metrics = {
    generated_at: '2027-01-02T06:36:51.404Z',
    statistics: {
      total_repositories: 99,
      public_repositories: 32,
      private_repositories: 67,
    },
    languages: {
      TypeScript: 60,
      'A & B <x>': 15,
      'C#': 10,
      Python: 8,
      JavaScript: 6,
      HTML: 4,
    },
    top_repositories: [{ name: 'PublicOnly' }],
  };

  for (const theme of ['dark', 'light']) {
    const svg = renderProofBarSvg(metrics, theme);
    assert.match(svg, /^<svg\b[^>]*viewBox="0 0 1200 132"/);
    assert.match(svg, /<\/svg>\s*$/);
    assert.equal(svg.includes('NaN'), false);
    assert.equal(svg.includes('undefined'), false);
    assert.equal(svg.includes('99'), true);
    assert.equal(svg.includes('32 public · 67 private'), true);
    assert.equal(svg.includes('A &amp; B &lt;x'), true);
    assert.equal(svg.includes('C#'), true);
    assert.equal(svg.includes('TypeScript'), true);
    assert.equal(svg.includes('Synced Jan 2, 2027'), true);
    assert.equal(svg.includes('PublicOnly'), false);
    assert.equal(svg.includes(`bar-clip-${theme}`), true);
  }

  assert.equal(renderProofBarSvg(metrics, 'dark').includes('#0c1322'), true);
  assert.equal(renderProofBarSvg(metrics, 'light').includes('#fcfaf6'), true);
});

test('renderProofBarSvg hides private count in public-only mode', () => {
  const metrics = {
    generated_at: '2027-01-02T06:36:51.404Z',
    statistics: {
      total_repositories: 32,
      public_repositories: 32,
      private_repositories: 0,
    },
    languages: { TypeScript: 20, JavaScript: 12 },
    top_repositories: [],
  };

  const svg = renderProofBarSvg(metrics, 'dark');
  assert.equal(svg.includes('32 public repos'), true);
  assert.equal(svg.includes('0 private'), false);
});

test('renderProofBarSvg handles empty languages without NaN', () => {
  const metrics = {
    generated_at: '2027-01-02T06:36:51.404Z',
    statistics: {
      total_repositories: 0,
      public_repositories: 0,
      private_repositories: 0,
    },
    languages: {},
    top_repositories: [],
  };

  const svg = renderProofBarSvg(metrics, 'dark');
  assert.equal(svg.includes('NaN'), false);
  assert.equal(svg.includes('undefined'), false);
  assert.equal(svg.includes('No languages detected'), true);
  assert.equal(svg.includes('0 public repos'), true);
});

test('generateMetrics writes metrics.json, proof-bar-dark.svg, and proof-bar-light.svg', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oladizz-metrics-'));
  const outputDir = path.join(tmpRoot, 'data');
  const assetsDir = path.join(tmpRoot, 'assets');
  const logger = createLogger();

  try {
    const requestFn = async (url) => {
      if (url === 'https://api.github.com/users/Oladizz') {
        return makeUser({ public_repos: 1 });
      }
      if (url === 'https://api.github.com/users/Oladizz/repos?per_page=100&type=owner&sort=updated&direction=desc&page=1') {
        return [makeRepo('pub-one', { language: 'TypeScript' })];
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await generateMetrics({
      pat: '',
      githubToken: 'builtin-token',
      username: 'Oladizz',
      requestFn,
      logger,
      outputDir,
      assetsDir,
    });

    const jsonPath = path.join(outputDir, 'metrics.json');
    const darkPath = path.join(assetsDir, 'proof-bar-dark.svg');
    const lightPath = path.join(assetsDir, 'proof-bar-light.svg');

    assert.equal(fs.existsSync(jsonPath), true);
    assert.equal(fs.existsSync(darkPath), true);
    assert.equal(fs.existsSync(lightPath), true);

    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(parsed.statistics.total_repositories, 1);
    assert.equal(fs.readFileSync(darkPath, 'utf8').includes('#0c1322'), true);
    assert.equal(fs.readFileSync(lightPath, 'utf8').includes('#fcfaf6'), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
