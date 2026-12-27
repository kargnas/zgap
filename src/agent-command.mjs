import { main } from "./cli.mjs";

// Programs such as T3 Code accept only an executable path, so each agent also has its own command.
export async function runAgentCommand(agent) {
  try {
    process.exitCode = await main({ argv: [agent, ...process.argv.slice(2)] });
  } catch (error) {
    console.error(`zgap: ${error.message}`);
    process.exitCode = 1;
  }
}
