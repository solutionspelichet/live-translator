// ESLint 9 flat config (Expo's recommended rules). Run with `npm run lint`. Not part of CI yet: the codebase is not lint-clean.
// .cjs because package.json has "type": "module".
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['node_modules/*', 'dist/*', 'dist-web/*', 'dist-root/*', 'dist-pages/*', 'android/*', 'ios/*', '.expo/*'],
  },
]);
