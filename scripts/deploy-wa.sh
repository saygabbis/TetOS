#!/usr/bin/env bash
# Deploy do runner WhatsApp em produção via GNU screen. O GitHub Actions roda depois de avançar o
# código com `git merge --ff-only` (nunca reset: os JSON de data/ rastreados mudam o tempo todo na VPS).
#
# Seguro:
#  - só reinstala dependências se package.json/package-lock.json mudaram (DEPLOY_BEFORE = commit
#    anterior), e com a Teto já parada (apagar o node_modules com ela rodando quebra imports);
#  - espera a Teto parar DE VERDADE antes de subir de novo (duas Tetos no mesmo número = problema);
#  - só dá certo quando o log mostra "connected — jid"; senão o deploy falha (fica vermelho no Actions).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SCREEN_NAME="${TETOS_SCREEN_NAME:-TetOS}"
# Supervisor religa o runner se ele cair. Direto no node (sem npm no meio: economiza memória).
START_CMD="${TETOS_START_CMD:-node scripts/supervisor.js}"
STOP_WAIT="${TETOS_DEPLOY_STOP_WAIT:-60}"       # segundos esperando a Teto parar
CONNECT_WAIT="${TETOS_DEPLOY_CONNECT_WAIT:-180}" # segundos esperando conectar no WhatsApp
# Processos da Teto: só node rodando o supervisor ou o runner (não casa com um grep/ssh que só cite o nome).
PROC_PATTERN="${TETOS_PROC_PATTERN:-^([^ ]*/)?node .*(whatsapp/runner\.js|scripts/supervisor\.js)}"
ME="$(id -u)"

log() { echo "[deploy-wa] $*"; }
die() { echo "[deploy-wa] ERRO: $*" >&2; exit 1; }

[ -f ".env" ] || die "arquivo .env ausente em $ROOT (crie no servidor antes do primeiro deploy)"
command -v screen >/dev/null 2>&1 || die "GNU screen não encontrado (sudo apt install screen)"

screen_exists() { screen -ls | grep -q "[0-9]*\.${SCREEN_NAME}[[:space:]]"; }
teto_running() { pgrep -u "$ME" -f "$PROC_PATTERN" >/dev/null; }
today_log() { echo "data/logs/runner-$(date -u +%F).log"; }
connected_count() { grep -c "connected — jid" "$1" 2>/dev/null || true; }

need_install=0
if [ -n "${DEPLOY_BEFORE:-}" ] && ! git diff --quiet "$DEPLOY_BEFORE" HEAD -- package.json package-lock.json; then
  need_install=1
fi

# 1. Para a Teto (Ctrl+C na screen) e espera não sobrar processo.
if screen_exists && teto_running; then
  log "parando a Teto na screen ${SCREEN_NAME}..."
  screen -S "$SCREEN_NAME" -X stuff $'\003'
fi
for _ in $(seq 1 "$STOP_WAIT"); do teto_running || break; sleep 1; done
if teto_running; then
  die "a Teto não parou em ${STOP_WAIT}s; não vou subir outra por cima. Processos: $(pgrep -u "$ME" -af "$PROC_PATTERN" | tr '\n' ' ')"
fi

# 2. Dependências, só se mudaram (com a Teto parada). O npm ci apaga o node_modules antes de
#    instalar: o antigo fica guardado e volta se a instalação falhar, pra Teto não ficar fora do ar.
install_failed=0
if [ "$need_install" = 1 ]; then
  log "package.json/package-lock.json mudaram: npm ci..."
  rm -rf node_modules.antes-deploy
  [ -d node_modules ] && mv node_modules node_modules.antes-deploy
  if npm ci --no-audit --no-fund; then
    rm -rf node_modules.antes-deploy
  else
    install_failed=1
    log "npm ci FALHOU: voltando o node_modules de antes"
    rm -rf node_modules
    if [ -d node_modules.antes-deploy ]; then mv node_modules.antes-deploy node_modules; fi
  fi
else
  log "dependências iguais: sem npm ci"
fi

# 3. Sobe de novo e espera conectar.
LOG_BEFORE="$(today_log)"
N_BEFORE="$(connected_count "$LOG_BEFORE")"
if screen_exists; then
  log "subindo na screen ${SCREEN_NAME}: ${START_CMD}"
  screen -S "$SCREEN_NAME" -X stuff "cd \"$ROOT\" && ${START_CMD}"$'\r'
else
  log "screen ${SCREEN_NAME} não existe: criando..."
  screen -dmS "$SCREEN_NAME" bash -lc "cd \"$ROOT\" && exec ${START_CMD}"
fi

ok=0
for _ in $(seq 1 $((CONNECT_WAIT / 3))); do
  LOG_NOW="$(today_log)"
  base=0; [ "$LOG_NOW" = "$LOG_BEFORE" ] && base="${N_BEFORE:-0}"
  n="$(connected_count "$LOG_NOW")"
  if [ "${n:-0}" -gt "$base" ]; then ok=1; break; fi
  sleep 3
done
if [ "$ok" != 1 ]; then
  echo "[deploy-wa] últimas linhas do log:" >&2
  tail -n 20 "$(today_log)" >&2 2>/dev/null || true
  die "a Teto não conectou no WhatsApp em ${CONNECT_WAIT}s"
fi
log "Teto conectada no WhatsApp."

# 4. API da UI (PM2), se ela roda aqui: carrega o código novo com a config do repo.
if [ -f scripts/pm2.config.cjs ] && command -v pm2 >/dev/null 2>&1 && pm2 describe tetos-api >/dev/null 2>&1; then
  log "reiniciando a tetos-api (PM2)..."
  pm2 restart scripts/pm2.config.cjs --only tetos-api >/dev/null
  pm2 save >/dev/null 2>&1 || true
fi

if [ "$install_failed" = 1 ]; then
  die "o npm ci falhou; a Teto subiu com as dependências de antes (código $(git log --oneline -1)). Rode o npm ci à mão."
fi
log "deploy concluído: $(git log --oneline -1)"
