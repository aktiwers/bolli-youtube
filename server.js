const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const app = express();
const port = Number(process.env.PORT) || 3000;
const host = '0.0.0.0';
const webDir = path.join(__dirname, 'apps', 'bolli-youtube');
const appBundle = path.join(webDir, 'app.js');

if (!fs.existsSync(appBundle)) {
  execFileSync(process.execPath, [path.join(__dirname, 'build.mjs')], {
    cwd: __dirname,
    stdio: 'inherit',
  });
}

app.use(express.static(webDir));

app.use((req, res) => {
  res.sendFile(path.join(webDir, 'index.html'));
});

app.listen(port, host, () => {
  console.log(`Bolli YouTube listening on http://${host}:${port}`);
});
