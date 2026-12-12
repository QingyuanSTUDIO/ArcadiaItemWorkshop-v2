module.exports = {
  apps: [{
    name: 'arcadia-item-workshop-v2',
    script: './src/server.js',
    cwd: __dirname,
    instances: 1,
    autorestart: true,
    watch: false,
    max_memory_restart: '300M',
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: 9191,
      DATABASE_PATH: require('node:path').join(__dirname, 'data', 'workshop-v2.sqlite'),
    },
  }],
};
