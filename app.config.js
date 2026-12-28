// app.json plus what depends on where the web version is hosted: EXPO_BASE_URL = the path of the site (GitHub Pages serves a project at
// /<repo>/, a custom domain or Netlify / Cloudflare Pages at the root: leave it empty there).
// android.versionCode = the GitHub Actions run number (GITHUB_RUN_NUMBER, always set there; 1 for a local build): every APK built by the
// workflow has a higher versionCode than the previous one, so Android installs it over the old version (keys and settings kept).
const base = require('./app.json');

function versionCode() {
  const n = Number.parseInt(process.env.GITHUB_RUN_NUMBER ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

module.exports = () => {
  const baseUrl = (process.env.EXPO_BASE_URL || '').replace(/\/+$/, '');
  return {
    expo: {
      ...base.expo,
      android: { ...(base.expo.android ?? {}), versionCode: versionCode() },
      experiments: { ...(base.expo.experiments ?? {}), ...(baseUrl ? { baseUrl } : {}) },
    },
  };
};
