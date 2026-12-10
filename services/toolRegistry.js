const os = require("os");

const TOOLS = {
  "system.info": {
    risk: "low",
    server: true,
    run: () => ({
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      uptimeSec: Math.round(os.uptime()),
    }),
  },
  "file.read": { risk: "medium", server: false },
  "file.write": { risk: "high", server: false },
  "system.notify": { risk: "low", server: false },
};

function get(name) {
  return TOOLS[name] || null;
}

function isKnown(name) {
  return Boolean(TOOLS[name]);
}

function isServerSide(name) {
  return Boolean(TOOLS[name] && TOOLS[name].server);
}

function runServer(name, params) {
  const tool = TOOLS[name];
  if (!tool || !tool.run) throw new Error(`tool ${name} is not server-side`);
  return tool.run(params || {});
}

function names() {
  return Object.keys(TOOLS);
}

module.exports = { get, isKnown, isServerSide, runServer, names };
