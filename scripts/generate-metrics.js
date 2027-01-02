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

const PROOF_BAR_PALETTES = {
  dark: {
    bg: '#060911',
    card: '#0c1322',
    border: '#1e293b',
    divider: '#1e293b',
    track: '#162033',
    accent: '#38bdf8',
    green: '#22c55e',
    pillBg: '#0a1f1c',
    pillBorder: '#14532d',
    text: '#f8fafc',
    sub: '#94a3b8',
    muted: '#64748b',
  },
  light: {
    bg: '#f4efe6',
    card: '#fcfaf6',
    border: '#e2ddd3',
    divider: '#e2ddd3',
    track: '#e8e2d8',
    accent: '#0284c7',
    green: '#16a34a',
    pillBg: '#ecfdf5',
    pillBorder: '#bbf7d0',
    text: '#0f172a',
    sub: '#475569',
    muted: '#64748b',
  },
};

const LANGUAGE_COLORS = {
  TypeScript: '#3178c6',
  Python: '#3572a5',
  JavaScript: '#e5c04a',
  Solidity: '#aa6746',
  HTML: '#e34c26',
  CSS: '#663399',
  'C#': '#178600',
  Rust: '#dea584',
  Go: '#00add8',
  Makefile: '#427819',
};

const UTC_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function escapeXml(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatUtcDate(isoString) {
  if (!isoString) {
    return 'Today';
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return 'Today';
  }
  return `${UTC_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function truncateLabel(label, maxLen) {
  const str = String(label || '');
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function renderProofBarSvg(metrics, theme = 'dark') {
  const safeTheme = theme === 'light' ? 'light' : 'dark';
  const p = PROOF_BAR_PALETTES[safeTheme];
  const stats = (metrics && metrics.statistics) || {};
  const totalRepos = Number(stats.total_repositories) || 0;
  const publicRepos = Number(stats.public_repositories) || 0;
  const privateRepos = Number(stats.private_repositories) || 0;
  const reposSubtext = privateRepos > 0
    ? `${publicRepos} public · ${privateRepos} private`
    : `${publicRepos} public repos`;

  const barX = 316;
  const barY = 52;
  const barWidth = 560;
  const barHeight = 14;

  const langEntries = Object.entries((metrics && metrics.languages) || {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5);
  const langTotal = langEntries.reduce((sum, [, count]) => sum + Number(count), 0);

  let segmentsSvg = '';
  let legendSvg = `<text x="${barX}" y="98" fill="${p.muted}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12">No languages detected</text>`;

  if (langTotal > 0) {
    let cursorX = barX;
    const segments = [];
    const legendItems = [];

    langEntries.forEach(([lang, rawCount], index) => {
      const count = Number(rawCount);
      const isLast = index === langEntries.length - 1;
      const segWidth = isLast
        ? Math.max(0, barX + barWidth - cursorX)
        : Math.round((count / langTotal) * barWidth * 100) / 100;
      const color = LANGUAGE_COLORS[lang] || p.accent;
      const pct = Math.round((count / langTotal) * 100);
      const itemX = barX + index * 112;

      segments.push(
        `<rect x="${cursorX.toFixed(2)}" y="${barY}" width="${segWidth.toFixed(2)}" height="${barHeight}" fill="${color}"/>`
      );
      legendItems.push(
        `<circle cx="${itemX + 5}" cy="94" r="4.5" fill="${color}"/>` +
        `<text x="${itemX + 15}" y="98" fill="${p.sub}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12" font-weight="500">${escapeXml(truncateLabel(lang, 10))} ${pct}%</text>`
      );

      cursorX += segWidth;
    });

    segmentsSvg = `<g clip-path="url(#bar-clip-${safeTheme})">${segments.join('')}</g>`;
    legendSvg = legendItems.join('\n  ');
  }

  const syncedDate = escapeXml(formatUtcDate(metrics && metrics.generated_at));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 132" width="1200" height="132" role="img" aria-label="Live build proof bar: ${totalRepos} repositories shipped">
  <defs>
    <linearGradient id="top-edge-${safeTheme}" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${p.accent}" stop-opacity="0"/>
      <stop offset="50%" stop-color="${p.accent}" stop-opacity="0.65"/>
      <stop offset="100%" stop-color="${p.accent}" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="bar-clip-${safeTheme}">
      <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="7"/>
    </clipPath>
  </defs>
  <rect x="1" y="1" width="1198" height="130" rx="16" fill="${p.card}" stroke="${p.border}" stroke-width="1"/>
  <line x1="24" y1="1.5" x2="1176" y2="1.5" stroke="url(#top-edge-${safeTheme})" stroke-width="1.5"/>
  <line x1="284" y1="24" x2="284" y2="108" stroke="${p.divider}" stroke-width="1"/>
  <line x1="904" y1="24" x2="904" y2="108" stroke="${p.divider}" stroke-width="1"/>

  <text x="36" y="34" fill="${p.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="11" font-weight="600" letter-spacing="1.2">REPOS SHIPPED</text>
  <text x="36" y="82" fill="${p.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="42" font-weight="800">${totalRepos}</text>
  <text x="36" y="108" fill="${p.sub}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12.5" font-weight="500">${escapeXml(reposSubtext)}</text>

  <text x="${barX}" y="34" fill="${p.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="11" font-weight="600" letter-spacing="1.2">LANGUAGE MIX · LIVE</text>
  <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="7" fill="${p.track}"/>
  ${segmentsSvg}
  ${legendSvg}

  <rect x="936" y="24" width="166" height="24" rx="12" fill="${p.pillBg}" stroke="${p.pillBorder}" stroke-width="1"/>
  <circle cx="951" cy="36" r="4" fill="${p.green}"/>
  <text x="962" y="40" fill="${p.green}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="10.5" font-weight="700" letter-spacing="0.6">LIVE · AUTO-SYNCED</text>
  <text x="936" y="78" fill="${p.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="14" font-weight="600">React · TS · Solidity · Base</text>
  <text x="936" y="104" fill="${p.muted}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12">Synced ${syncedDate}</text>
</svg>
`;
}

function writeProofBars(metrics, assetsDir) {
  if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
  }
  const darkPath = path.join(assetsDir, 'proof-bar-dark.svg');
  const lightPath = path.join(assetsDir, 'proof-bar-light.svg');
  fs.writeFileSync(darkPath, renderProofBarSvg(metrics, 'dark'));
  fs.writeFileSync(lightPath, renderProofBarSvg(metrics, 'light'));
  return { darkPath, lightPath };
}

function renderProofBarsFromMetricsFile(
  metricsPath = path.join(__dirname, '../data/metrics.json'),
  assetsDir = path.join(__dirname, '../assets')
) {
  const metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
  return writeProofBars(metrics, assetsDir);
}

async function generateMetrics(options = {}) {
  const logger = options.logger || console;
  const outputDir = options.outputDir || path.join(__dirname, '../data');
  const assetsDir = options.assetsDir || path.join(__dirname, '../assets');
  logger.log('📊 Starting metrics generation...');

  try {
    const { userData, allRepos, mode } = await fetchAccountData(options);
    logger.log(`Found ${allRepos.length} repositories (${mode} mode)`);

    logger.log('Aggregating data...');
    const metrics = buildMetrics(userData, allRepos);

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const outputPath = path.join(outputDir, 'metrics.json');
    fs.writeFileSync(outputPath, JSON.stringify(metrics, null, 2) + '\n');

    const { darkPath, lightPath } = writeProofBars(metrics, assetsDir);

    logger.log('✅ Metrics generated successfully!');
    logger.log(`   Mode: ${mode} (private repos included in counts: ${mode === 'authenticated'})`);
    logger.log(`   Total Repos: ${metrics.statistics.total_repositories}`);
    logger.log(`   Total Stars: ${metrics.statistics.total_stars}`);
    logger.log(`   Top Languages: ${Object.keys(metrics.languages).slice(0, 3).join(', ')}`);
    logger.log(`   Output: ${outputPath}`);
    logger.log(`   Proof Bars: ${darkPath}, ${lightPath}`);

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
  escapeXml,
  formatUtcDate,
  renderProofBarSvg,
  renderProofBarsFromMetricsFile,
  generateMetrics,
};

if (require.main === module) {
  if (process.argv.includes('--render-only')) {
    const { darkPath, lightPath } = renderProofBarsFromMetricsFile();
    console.log(`✅ Proof bars rendered: ${darkPath}, ${lightPath}`);
  } else {
    generateMetrics();
  }
}
