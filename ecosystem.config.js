module.exports = {
  apps: [{
    name: 'wa-sticker-bot',
    script: 'index.js',
    cwd: __dirname,
    autorestart: true,
    watch: false,
    max_memory_restart: '500M',
    env: { NODE_ENV: 'production', PAIRING_NUMBER: process.env.PAIRING_NUMBER || '' },
  }],
};
