import { PROJECT_ROOT, loadDotEnv, toJson } from '../../src/core/config.js';
import { scanDirectoryForSecrets } from '../../src/core/evidence.js';

async function main(): Promise<void> {
  loadDotEnv();
  const res = await scanDirectoryForSecrets(PROJECT_ROOT);
  console.log(toJson(res));
  if (!res.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
