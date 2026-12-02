import fs from "node:fs";
import { continueMigratedResidents } from "./gaia-u7-role-flow.mjs";

const { root, old, worldId } = JSON.parse(fs.readFileSync(0, "utf8"));
const result = await continueMigratedResidents(root, old, worldId);
process.stdout.write(JSON.stringify(result));
