import { runBuildPipeline } from './build-pipeline.mjs';

const contentOnly = process.argv.includes('--content-only') || process.env.KB_CONTENT_ONLY === '1';
await runBuildPipeline({ contentOnly });
