import { discardCommand } from './commands.ts';
import { runCli } from './run.ts';

await runCli((queue) => discardCommand(process.argv.slice(2), queue));
