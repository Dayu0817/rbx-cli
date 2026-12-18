const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

try {
  const build = readFileSync(join(__dirname, 'current'), 'utf8').trim();
  if (!/^[1-9]\d*$/.test(build)) throw new Error('Invalid active build number');
  const release = join(__dirname, 'versions', build);
  const { version } = require(join(release, 'package.json'));
  const entry = join(release, 'dist', 'cli', 'main.js');
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    let repair = true;
    try { repair = require(join(release, 'dist', 'cli', 'daemon-health.js')).needsMaintenance(release); } catch {}
    if (repair) {
      const child = require('node:child_process').spawn(process.execPath, [join(release, 'install-rbx.mjs'), 'repair'], {
        detached: true, windowsHide: true, stdio: 'ignore',
      });
      child.on('error', () => {}).unref();
    }
    console.log(version + '+build.' + build);
  } else {
    process.argv[1] = entry;
    import(pathToFileURL(entry).href).catch(fail);
  }
} catch (error) {
  fail(error);
}

function fail(error) {
  console.error('Could not start rbx: ' + error.message);
  process.exitCode = 1;
}
