"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const tmp = path.join(root, ".tmp");
fs.mkdirSync(tmp, { recursive: true });

const nodeGyp = require.resolve("node-gyp/bin/node-gyp.js");
const result = spawnSync(process.execPath, [nodeGyp, "rebuild"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    TEMP: tmp,
    TMP: tmp
  }
});

process.exit(result.status ?? 1);
