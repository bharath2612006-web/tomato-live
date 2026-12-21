// Bundles the server entry points into dist/. npm packages stay external and are
// installed in the runtime image (swagger-ui static assets and argon2's native
// binary must be resolved from node_modules).
import { build } from 'esbuild';

await build({
  entryPoints: {
    api: 'src/api/main.ts',
    worker: 'src/worker/main.ts',
    simrunner: 'src/sim/runner.ts',
    migrate: 'src/db/migrate.ts',
    simulate: '../../scripts/simulator/cli.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
