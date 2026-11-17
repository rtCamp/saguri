#!/bin/sh
# Pack dist/ as it would be published, install the tarball into an empty
# project and run the installed CLI. Run from the repository root after a build.
set -eu
root=$(pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tarball=$(cd dist && npm pack --silent --workspaces=false --pack-destination "$work")
npm install --prefix "$work/install" --omit=dev "$work/$tarball"
sgr="$work/install/node_modules/.bin/sgr"
"$sgr" doctor --json
mkdir "$work/fixture"
cp "$root/demos/wordpress/plugin.php" "$work/fixture/plugin.php"
"$sgr" index "$work/fixture" --json > "$work/index.json"
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.status !== "ok" || r.failed.length || r.truncated) throw new Error(`index incomplete: ${r.status}`);' "$work/index.json"
echo "packed install ok: $tarball"
