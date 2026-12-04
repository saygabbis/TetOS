// --max-semi-space-size=8: área de objetos novos do Node com 8 MB (o padrão chega a 16) = ~17 MB a
// menos de RAM por processo. Menor que 8 piora (testado na VPS em 2026-12-04).
const NODE_MEM = '--max-semi-space-size=8';

module.exports = {
  apps: [
    {
      name: 'tetos-api',
      script: 'src/infra/api/server.js',
      interpreter: 'node',
      node_args: NODE_MEM,
      env: {
        NODE_ENV: 'production'
      }
    },
    {
      name: 'tetos-wa',
      script: 'src/integrations/whatsapp/runner.js',
      interpreter: 'node',
      node_args: NODE_MEM,
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
