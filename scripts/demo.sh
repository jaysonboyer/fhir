#!/usr/bin/env bash
# The Kafka + agents + Spark demo in tmux: every long-running process in its own titled pane, so all the logs
# are visible side by side. Window 1 (demo) holds the services, window 2 (spark) the Spark jobs. Run from anywhere: pnpm demo (repo root). Stop: pnpm demo:stop.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PIPE=$ROOT/apps/kafka-pipeline
DASH=$ROOT/apps/care-dashboard
FHIR=$ROOT/apps/fhir-server
AUTH=$ROOT/apps/smart-auth
S=fhir-demo

command -v tmux >/dev/null || { echo "tmux is not installed. Run: brew install tmux"; exit 1; }
if tmux has-session -t "$S" 2>/dev/null; then exec tmux attach -t "$S"; fi
if lsof -iTCP:3006 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Something is already on port 3006 (another pnpm dev?). Stop it first."; exit 1
fi

echo "Starting Kafka, Kafka UI and Postgres..."
(cd "$PIPE" && docker compose up -d kafka kafka-ui postgres)
until (cd "$PIPE" && docker compose exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list) >/dev/null 2>&1; do
  sleep 2
done
[ -d "$PIPE/.cache/fhir" ] || echo "No Synthea data yet: run 'pnpm generate' in the producer pane before 'pnpm produce'."

# pane <window> <title> <dir> <command>: the first pane of a window creates it; later ones split it. Titles the
# pane, starts the command, keeps the grid even.
pane() {
  if ! tmux has-session -t "$S" 2>/dev/null; then
    tmux new-session -d -s "$S" -n "$1" -c "$3" -x 240 -y 60
  elif ! tmux list-windows -t "$S" -F '#W' | grep -qx "$1"; then
    tmux new-window -d -t "$S" -n "$1" -c "$3"
  else
    tmux split-window -t "$S:$1" -c "$3"
  fi
  tmux select-pane -t "$S:$1" -T "$2"
  [ -n "$4" ] && tmux send-keys -t "$S:$1" "$4" Enter
  tmux select-layout -t "$S:$1" tiled >/dev/null
}

# Window 1, demo: the services.
pane demo "sink: Kafka -> Postgres" "$PIPE" "pnpm sink"
pane demo "alerts: ED visits and admissions" "$PIPE" "pnpm alerts"
pane demo "care-gaps: HbA1c over 7%" "$PIPE" "pnpm care-gaps"
pane demo "care-agent: Claude drafts tasks" "$DASH" "pnpm care-agent"
pane demo "dashboard: http://localhost:3006" "$DASH" "pnpm dev"
pane demo "fhir-server: http://127.0.0.1:3007/fhir" "$FHIR" "pnpm dev"
pane demo "smart-auth: http://localhost:3005 (SMART + gateway)" "$AUTH" "pnpm dev"
pane demo "producer: press Enter to replay" "$PIPE" ""
tmux send-keys -t "$S:demo" "pnpm produce" # typed, not run: you start the replay when the audience is watching

# Window 2, spark: the two streaming jobs start now and read the same replay; risk is a batch job over the
# lake, so it is typed and waits until the lake has its first batch.
pane spark "spark lake: Kafka -> Parquet (UI :4040)" "$PIPE" "pnpm spark:lake"
pane spark "spark ed-windows: 2+ ED visits in 30 days (UI :4041)" "$PIPE" "pnpm spark:ed-windows"
pane spark "spark risk: press Enter once the lake has a batch (UI :4042)" "$PIPE" ""
tmux send-keys -t "$S:spark" "pnpm spark:risk"
tmux select-window -t "$S:demo"

tmux set -t "$S" mouse on # click a pane to focus it, scroll its log with the wheel
tmux set -t "$S" pane-border-status top
tmux set -t "$S" pane-border-format " #{pane_index}: #{pane_title} "
exec tmux attach -t "$S"
