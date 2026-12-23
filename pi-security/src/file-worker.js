// This entry point and all actual filesystem operations run inside the selected profile.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const { tool, args, id } = JSON.parse(Buffer.concat(input));
const pi = await import(pathToFileURL(join(process.argv[2], 'dist/bundle/index.js')));
const factories = { read: pi.createReadTool, write: pi.createWriteTool, edit: pi.createEditTool,
  ls: pi.createLsTool, find: pi.createFindTool, grep: pi.createGrepTool };
try {
  const result = await factories[tool](process.cwd()).execute(id, args);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error.message);
  process.exitCode = 1;
}
