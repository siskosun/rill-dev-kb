import { runNodeScript, runRspressBuild, runTypecheck } from './proc-utils.mjs';

export async function runBuildPipeline() {
  runTypecheck();
  runNodeScript('scripts/clean-generated.mjs');
  runNodeScript('scripts/build-demos.mjs');
  runRspressBuild();
  runNodeScript('scripts/check-build.mjs');
}
