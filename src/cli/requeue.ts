import { systemClock } from '../ports/clock.ts';
import { requeueCommand } from './commands.ts';
import { runCli } from './run.ts';

await runCli((queue) => requeueCommand(process.argv.slice(2), queue, systemClock));
