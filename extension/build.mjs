import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const watch = process.argv.includes('--watch');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/extension.js',
  external: ['vscode', 'cpu-features', '*.node'],
  sourcemap: true,
  logLevel: 'info',
};

function copyAgents() {
  fs.mkdirSync('dist/server', { recursive: true });
  for (const name of ['agent.js', 'agent.sh']) {
    const src = fs.readFileSync(path.join('server', name), 'utf8');
    fs.writeFileSync(path.join('dist/server', name), src.replaceAll('__VERSION__', pkg.version));
  }
  fs.chmodSync(path.join('dist/server', 'agent.sh'), 0o755);
}

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  copyAgents();
  console.log('watching...');
} else {
  await esbuild.build(options);
  copyAgents();
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], {
    stdio: 'inherit',
  });
}
