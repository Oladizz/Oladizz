#!/usr/bin/env node

const https = require('https');
const fs = require('fs');
const path = require('path');

const USERNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 30000;

function validateUsername(username) {
  const trimmed = String(username || '').trim();
  if (!USERNAME_PATTERN.test(trimmed)) {
    throw new Error(`Invalid GitHub username: "${trimmed}"`);
  }
  return trimmed;
}

function makeRequest(url, token) {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'GitHub-Metrics-Generator',
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Invalid JSON response: ${e.message}`));
          }
        } else {
          const err = new Error(`HTTP ${res.statusCode}: ${data}`);
          err.statusCode = res.statusCode;
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });

    req.on('error', reject);
  });
}

async function fetchPaginatedRepos(baseUrl, token, requestFn = makeRequest, logger = console) {
  const allRepos = [];
  let page = 1;

  while (true) {
    logger.log(`  Fetching page ${page}...`);
    const repos = await requestFn(`${baseUrl}&page=${page}`, token);

    if (!Array.isArray(repos)) {
      throw new Error('Unexpected response format: expected an array of repositories');
    }

    if (repos.length === 0) {
      break;
    }

    allRepos.push(...repos);

    if (repos.length < PAGE_SIZE) {
      break;
    }

    page++;
  }

  return allRepos;
}

async function fetchAccountData({
  pat = process.env.GITHUB_PAT,
  githubToken = process.env.GITHUB_TOKEN,
  username = process.env.GITHUB_USERNAME || process.env.GITHUB_REPOSITORY_OWNER || 'Oladizz',
  requestFn = makeRequest,
  logger = console,
} = {}) {
  const cleanPat = String(pat || '').trim();
  const cleanGithubToken = String(githubToken || '').trim();
  const validUsername = validateUsername(username);

  if (!cleanPat && !cleanGithubToken) {
    throw new Error('Neither GITHUB_PAT nor GITHUB_TOKEN environment variable is set');
  }

  const fetchPublic = async (token) => {
    const encodedUsername = encodeURIComponent(validUsername);
    logger.log(`Fetching public user info for ${validUsername}...`);
    const userData = await requestFn(`https://api.github.com/users/${encodedUsername}`, token);
    logger.log(`Fetching public repositories for ${validUsername}...`);
    const allRepos = await fetchPaginatedRepos(
      `https://api.github.com/users/${encodedUsername}/repos?per_page=${PAGE_SIZE}&type=owner&sort=updated&direction=desc`,
      token,
      requestFn,
      logger
    );
    return { userData, allRepos, mode: 'public' };
  };

  if (cleanPat && cleanPat !== cleanGithubToken) {
    try {
      logger.log('Fetching authenticated user info...');
      const userData = await requestFn('https://api.github.com/user', cleanPat);
      logger.log('Fetching repositories...');
      const allRepos = await fetchPaginatedRepos(
        `https://api.github.com/user/repos?per_page=${PAGE_SIZE}&sort=updated&direction=desc`,
        cleanPat,
        requestFn,
        logger
      );
      return { userData, allRepos, mode: 'authenticated' };
    } catch (err) {
      if ((err.statusCode === 401 || err.statusCode === 403) && cleanGithubToken) {
        logger.warn(`⚠️ GITHUB_PAT authentication failed (HTTP ${err.statusCode}); falling back to public endpoints with GITHUB_TOKEN.`);
        return fetchPublic(cleanGithubToken);
      }
      throw err;
    }
  }

  logger.log('ℹ️ No separate GITHUB_PAT configured; fetching public metrics with GITHUB_TOKEN.');
  return fetchPublic(cleanGithubToken);
}

function buildMetrics(userData, allRepos) {
  const languages = {};
  const topRepos = allRepos
    .filter((repo) => !repo.private)
    .sort((a, b) => b.stargazers_count - a.stargazers_count)
    .slice(0, 10);

  allRepos.forEach((repo) => {
    if (repo.language) {
      languages[repo.language] = (languages[repo.language] || 0) + 1;
    }
  });

  return {
    generated_at: new Date().toISOString(),
    user: {
      login: userData.login,
      name: userData.name || userData.login,
      avatar_url: userData.avatar_url,
      bio: userData.bio || 'No bio',
      location: userData.location || 'Not specified',
      public_repos: userData.public_repos,
      followers: userData.followers,
      following: userData.following,
      profile_url: userData.html_url,
    },
    statistics: {
      total_repositories: allRepos.length,
      public_repositories: allRepos.filter((r) => !r.private).length,
      private_repositories: allRepos.filter((r) => r.private).length,
      total_stars: allRepos.reduce((sum, repo) => sum + repo.stargazers_count, 0),
      total_forks: allRepos.reduce((sum, repo) => sum + repo.forks_count, 0),
      total_watchers: allRepos.reduce((sum, repo) => sum + repo.watchers_count, 0),
      total_issues: allRepos.reduce((sum, repo) => sum + repo.open_issues_count, 0),
      total_languages: Object.keys(languages).length,
    },
    languages: Object.entries(languages)
      .sort((a, b) => b[1] - a[1])
      .reduce((obj, [lang, count]) => {
        obj[lang] = count;
        return obj;
      }, {}),
    top_repositories: topRepos.map((repo) => ({
      name: repo.name,
      description: repo.description || 'No description',
      url: repo.html_url,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      watchers: repo.watchers_count,
      language: repo.language,
      topics: repo.topics || [],
      updated_at: repo.updated_at,
      created_at: repo.created_at,
    })),
  };
}

async function generateMetrics(options = {}) {
  const logger = options.logger || console;
  logger.log('📊 Starting metrics generation...');

  try {
    const { userData, allRepos, mode } = await fetchAccountData(options);
    logger.log(`Found ${allRepos.length} repositories (${mode} mode)`);

    logger.log('Aggregating data...');
    const metrics = buildMetrics(userData, allRepos);

    const dataDir = path.join(__dirname, '../data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    const outputPath = path.join(dataDir, 'metrics.json');
    fs.writeFileSync(outputPath, JSON.stringify(metrics, null, 2) + '\n');

    logger.log('✅ Metrics generated successfully!');
    logger.log(`   Mode: ${mode} (private repos included in counts: ${mode === 'authenticated'})`);
    logger.log(`   Total Repos: ${metrics.statistics.total_repositories}`);
    logger.log(`   Total Stars: ${metrics.statistics.total_stars}`);
    logger.log(`   Top Languages: ${Object.keys(metrics.languages).slice(0, 3).join(', ')}`);
    logger.log(`   Output: ${outputPath}`);

    return metrics;
  } catch (error) {
    logger.error('❌ Error generating metrics:', error.message);
    process.exit(1);
  }
}

module.exports = {
  validateUsername,
  makeRequest,
  fetchPaginatedRepos,
  fetchAccountData,
  buildMetrics,
  generateMetrics,
};

if (require.main === module) {
  generateMetrics();
}
