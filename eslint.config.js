import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    { ignores: ['dist'] },
    js.configs.recommended,
    {
        files: ['**/*.ts'],
        extends: [tseslint.configs.recommendedTypeChecked],
        languageOptions: { parserOptions: { project: ['./test/tsconfig.json'], tsconfigRootDir: import.meta.dirname } },
        rules: {
            // Cloud responses are untyped JSON and are checked where they are read.
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
            '@typescript-eslint/no-unsafe-argument': 'off',
            // A forgotten promise is how a failure goes unnoticed.
            '@typescript-eslint/no-floating-promises': ['error', {
                allowForKnownSafeCalls: [{ from: 'package', name: 'test', package: 'node:test' }]
            }],
            '@typescript-eslint/no-misused-promises': 'error',
            quotes: ['error', 'single'],
            'max-len': ['error', 140],
            eqeqeq: 'error'
        }
    }
);
