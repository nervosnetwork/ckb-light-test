const {spawnSync} = require('node:child_process');
const services = 'scripts/ci/legacy-dev-services.sh';

exports.mochaHooks = {
  afterEach() {
    if (this.currentTest.state === 'failed') {
      console.error(`Legacy dev diagnostic: ${this.currentTest.fullTitle()}`);
      spawnSync('sh', [services, 'status'], {stdio: 'inherit', timeout: 15_000});
    }
  },
  afterAll() {
    this.timeout(150_000);
    const stop = spawnSync('sh', [services, 'stop'], {stdio: 'inherit', timeout: 140_000});
    if (stop.error || stop.status !== 0) throw stop.error || Error(`Failed to stop dev nodes: ${stop.status}`);
  },
};
