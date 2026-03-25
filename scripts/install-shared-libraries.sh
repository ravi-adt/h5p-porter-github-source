#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LIBRARIES_DIR="$ROOT_DIR/libraries"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/h5p-shared-libraries.XXXXXX")"

cleanup() {
  rm -rf "$TMP_DIR"
}

trap cleanup EXIT

mkdir -p "$LIBRARIES_DIR"

copy_tree() {
  local source_dir="$1"
  local target_dir="$2"

  mkdir -p "$target_dir"
  cp -R "$source_dir"/. "$target_dir"/
}

download_github_library() {
  local repo="$1"
  local target_dir_name="$2"
  local archive_path="$TMP_DIR/${repo}.tar.gz"
  local source_dir=""

  echo "Downloading ${target_dir_name} from github.com/h5p/${repo}..."
  curl -fsSL "https://codeload.github.com/h5p/${repo}/tar.gz/refs/heads/master" -o "$archive_path"
  tar -xzf "$archive_path" -C "$TMP_DIR"

  source_dir="$(find "$TMP_DIR" -maxdepth 1 -type d -name "${repo}-*" | head -n 1)"
  if [[ -z "$source_dir" ]]; then
    echo "Could not find extracted directory for ${repo}" >&2
    exit 1
  fi

  copy_tree "$source_dir" "$LIBRARIES_DIR/$target_dir_name"
}

ensure_library_assets() {
  local target_dir_name="$1"
  local library_dir="$LIBRARIES_DIR/$target_dir_name"

  if [[ ! -f "$library_dir/library.json" ]]; then
    echo "Missing library.json for ${target_dir_name}" >&2
    exit 1
  fi

  local missing_assets
  missing_assets="$(
    node - "$library_dir" <<'NODE'
const fs = require('fs');
const path = require('path');

const libraryDir = process.argv[2];
const libraryJson = JSON.parse(fs.readFileSync(path.join(libraryDir, 'library.json'), 'utf8'));
const assets = [...(libraryJson.preloadedJs || []), ...(libraryJson.preloadedCss || [])];
const missing = assets
  .map((asset) => asset.path)
  .filter((assetPath) => !fs.existsSync(path.join(libraryDir, assetPath)));

process.stdout.write(missing.join('\n'));
NODE
  )"

  if [[ -n "$missing_assets" ]]; then
    if [[ "$target_dir_name" == "H5P.Components-1.0" ]]; then
      echo "Building ${target_dir_name} to generate missing runtime assets..."
      (
        cd "$library_dir"
        npm install
        npm run build
      )
    else
      echo "Library ${target_dir_name} is missing runtime assets:" >&2
      echo "$missing_assets" >&2
      exit 1
    fi
  fi
}

download_directory_listing() {
  local base_url="$1"
  local output_dir="$2"
  local index_file="$TMP_DIR/index.$RANDOM.html"

  mkdir -p "$output_dir"
  curl -fsSL "$base_url" -o "$index_file"

  while IFS= read -r href; do
    if [[ -z "$href" || "$href" == "../" || "$href" == "./" || "$href" == "/"* || "$href" == *"?"* || "$href" == *"#"* ]]; then
      continue
    fi

    if [[ "$href" == */ ]]; then
      download_directory_listing "${base_url}${href}" "$output_dir/${href%/}"
      continue
    fi

    mkdir -p "$output_dir/$(dirname "$href")"
    curl -fsSL "${base_url}${href}" -o "$output_dir/$href"
  done < <(
    grep -oE 'href="[^"]+"' "$index_file" \
      | sed -E 's/^href="([^"]+)"$/\1/' \
      | sed 's/&amp;/\&/g'
  )
}

download_index_library() {
  local target_dir_name="$1"
  shift
  local output_dir="$LIBRARIES_DIR/$target_dir_name"
  local base_url=""

  for base_url in "$@"; do
    if curl -fsSL "$base_url" -o "$TMP_DIR/probe.$RANDOM.html"; then
      echo "Downloading ${target_dir_name} from ${base_url}..."
      download_directory_listing "$base_url" "$output_dir"
      return 0
    fi
  done

  echo "Could not download ${target_dir_name} from any configured source." >&2
  exit 1
}

download_github_library "h5p-multi-choice" "H5P.MultiChoice-1.16"
download_github_library "h5p-question" "H5P.Question-1.5"
download_github_library "h5p-joubel-ui" "H5P.JoubelUI-1.3"
download_github_library "h5p-image" "H5P.Image-1.1"
download_github_library "h5p-font-icons" "H5P.FontIcons-1.0"
download_github_library "h5p-transition" "H5P.Transition-1.0"
download_github_library "h5p-components" "H5P.Components-1.0"
download_index_library "jQuery.ui-1.10" \
  "https://www.digital-global.net/web/app/uploads/h5p/libraries/jQuery.ui-1.10/" \
  "https://www.norsksonen.com/wp-content/uploads/h5p/libraries/jQuery.ui-1.10/"
download_index_library "FontAwesome-4.5" \
  "https://www.norsksonen.com/wp-content/uploads/h5p/libraries/FontAwesome-4.5/" \
  "https://www.digital-global.net/web/app/uploads/h5p/libraries/FontAwesome-4.5/"

ensure_library_assets "H5P.MultiChoice-1.16"
ensure_library_assets "H5P.Question-1.5"
ensure_library_assets "H5P.JoubelUI-1.3"
ensure_library_assets "H5P.Image-1.1"
ensure_library_assets "H5P.FontIcons-1.0"
ensure_library_assets "H5P.Transition-1.0"
ensure_library_assets "H5P.Components-1.0"
ensure_library_assets "jQuery.ui-1.10"
ensure_library_assets "FontAwesome-4.5"

echo "Shared H5P libraries installed in $LIBRARIES_DIR"
