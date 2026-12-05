#!/usr/bin/env node
import { setFollowDefault, setPinnedModel } from "../lib/model-mode.mjs";

function parse(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

const args = parse(process.argv.slice(2));
if (!args.config) {
  console.error("missing --config");
  process.exit(2);
}
try {
  const result = args.follow
    ? setFollowDefault(args.config)
    : setPinnedModel(args.config, { id: args.id, provider: args.provider });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error?.message || String(error));
  process.exit(1);
}
