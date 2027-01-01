import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores([
    'dist',
    '.agents/**',
    '.worktrees/**',
    '.claude/**',
    '.codegraph/**',
    '.omc/**',
    '.trae/**',
    'src-tauri/**',
    'doc/**',
    'docs/**',
    'hiven-*/**',
    'temp/**',
    'scripts/sandbox/**',
  ]),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    // Intentional mixed exports: public plugin UI SDK barrel, shadcn/Base UI primitives
    // (exporting variant helpers/hooks alongside components), plugin package entry files,
    // dynamic icon utility, and host hook modules that pair a hook with an internal view.
    files: [
      'src/plugin-ui.tsx',
      'src/components/ui/**/*.{ts,tsx}',
      'src/plugins/*/index.tsx',
      'src/components/resolveIcon.tsx',
      'src/components/pluginSurface/OutputActions.tsx',
      'src/components/pluginSurface/SurfaceFeedback.tsx',
      'src/components/pluginSurface/useAiSendGate.tsx',
    ],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
])
