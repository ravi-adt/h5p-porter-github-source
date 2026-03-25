import { spawn } from "node:child_process";
import path from "node:path";

const BIN_DIR = path.resolve("node_modules", ".bin");
const COMMAND_SUFFIX = process.platform === "win32" ? ".cmd" : "";
const children = [];
let shuttingDown = false;

function bin(name) {
  return path.join(BIN_DIR, `${name}${COMMAND_SUFFIX}`);
}

function stopAll(signal = "SIGTERM") {
  for (const child of children) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
}

function startProcess(name, command, args, extraEnv = {}) {
  const child = spawn(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
  });

  child.on("exit", (code, signal) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    stopAll(signal ?? "SIGTERM");

    if (signal) {
      console.error(`${name} exited with signal ${signal}`);
      process.exit(1);
    }

    process.exit(code ?? 0);
  });

  children.push(child);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    stopAll(signal);
    process.exit(0);
  });
}

startProcess("backend", bin("tsx"), ["watch", "--clear-screen=false", "server.ts"], {
  H5P_PORTER_FRONTEND_MODE: "vite",
});

startProcess("frontend", bin("vite"), ["--host", "0.0.0.0"]);
