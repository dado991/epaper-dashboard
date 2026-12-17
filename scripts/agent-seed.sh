#!/usr/bin/env bash
# Seed the agent stack's data folder (./.agent-data by default) with a copy of
# another stack's data (the dev stack's folder by default).
#
#   npm run agent:seed                          # from the dev data folder ($DEV_DATA_DIR, default ../db-data)
#   scripts/agent-seed.sh <folder-or-volume>    # from any data folder or Docker volume
#   FORCE=1 npm run agent:seed                  # replace an existing .agent-data
#
# Non-destructive for the source: the DB is copied with SQLite's online backup
# API (consistent even while the source stack is running) and the asset folders
# are copied read-only. The agent stack must be stopped while seeding.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

src="${1:-${DEV_DATA_DIR:-../db-data}}"
# A path to an existing folder is bind-mounted; anything else is a volume name.
if [ -d "$src" ]; then
  src="$(realpath "$src")"
  src_kind="folder"
else
  src_kind="volume"
fi
dest_dir="$(realpath -m "${AGENT_DATA_DIR:-./.agent-data}")"
agent_uid="${AGENT_UID:-$(id -u)}"
agent_gid="${AGENT_GID:-$(id -g)}"
agent_compose=(docker compose -f docker-compose.agent.yml)

case "$dest_dir" in
  / | "$HOME" | "$repo_root")
    echo "Refusing to seed into '$dest_dir' (its contents would be replaced)." >&2
    exit 1
    ;;
esac

if [ "$src_kind" = "volume" ] && ! docker volume inspect "$src" >/dev/null 2>&1; then
  echo "Source '$src' is neither an existing folder nor a Docker volume." >&2
  exit 1
fi

if [ -n "$("${agent_compose[@]}" ps -q 2>/dev/null)" ]; then
  echo "The agent stack is running. Stop it first: npm run agent:down" >&2
  exit 1
fi

if [ -e "$dest_dir/db.sqlite" ] && [ "${FORCE:-}" != "1" ]; then
  echo "$dest_dir already contains a database. Re-run with FORCE=1 to replace it." >&2
  exit 1
fi

# Build the backend image if needed: it ships node + better-sqlite3 for the backup.
backend_image="epaper-dashboard-agent-backend"
if ! docker image inspect "$backend_image" >/dev/null 2>&1; then
  "${agent_compose[@]}" build backend
fi

mkdir -p "$dest_dir"
# Clear previous contents (only reached when the folder is empty or FORCE=1).
# Done in a container because older files may be root-owned.
docker run --rm -v "$dest_dir:/dst" --entrypoint sh "$backend_image" \
  -c 'find /dst -mindepth 1 -delete'

# The source is mounted read-write only so SQLite can share the WAL
# index (-shm) with a running backend; the DB itself is opened read-only.
docker run --rm \
  -v "$src:/src" \
  -v "$dest_dir:/dst" \
  -w /app \
  -e AGENT_UID="$agent_uid" -e AGENT_GID="$agent_gid" \
  --entrypoint sh "$backend_image" -c '
    set -eu
    if [ -f /src/db.sqlite ]; then
      node --input-type=commonjs -e "
        const Database = require(\"better-sqlite3\");
        const db = new Database(\"/src/db.sqlite\", { readonly: true, fileMustExist: true });
        db.backup(\"/dst/db.sqlite\")
          .then(() => { db.close(); console.log(\"db.sqlite copied\"); })
          .catch((err) => { console.error(err); process.exit(1); });
      "
    else
      echo "no db.sqlite in the source, copying assets only"
    fi
    for d in widget-images immich-cache backups; do
      if [ -d "/src/$d" ]; then cp -a "/src/$d" /dst/ && echo "$d/ copied"; fi
    done
    chown -R "$AGENT_UID:$AGENT_GID" /dst
  '

echo "Seeded $dest_dir from $src_kind $src. Start it with: npm run agent:up"
