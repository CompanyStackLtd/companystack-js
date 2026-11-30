// After tsc: mark dist/cjs as CommonJS and make the CLI entry executable.
import { chmodSync, writeFileSync } from 'node:fs';
writeFileSync('dist/cjs/package.json', JSON.stringify({ type: 'commonjs' }) + '\n');
chmodSync('dist/esm/cli/main.js', 0o755);
