import { runNodeScript, runRspressBuild, runTypecheck } from './proc-utils.mjs';

export async function runBuildPipeline({ contentOnly = false } = {}) {
  if (contentOnly) {
    runNodeScript('scripts/clean-generated.mjs', ['--keep-generated-assets']);
    runRspressBuild({ skipTypeDoc: true });
    runNodeScript('scripts/check-build.mjs');
    return;
  }
  runTypecheck();
  runNodeScript('scripts/clean-generated.mjs');
  runNodeScript('scripts/build-demos.mjs');
  runRspressBuild();
  runNodeScript('scripts/check-build.mjs');
}
