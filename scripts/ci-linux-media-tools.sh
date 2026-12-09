#!/usr/bin/env bash
set -euo pipefail

has_components() {
  local tool=$1 listing=$2
  shift 2
  # Recent FFmpeg adds a device flag before the lavfi name.
  "$tool" -hide_banner "$listing" | awk -v required="$*" '
    $1 ~ /^[A-Z.]+$/ {
      count = split($2 == "d" ? $3 : $2, names, ",")
      for (i = 1; i <= count; i++) present[names[i]] = 1
    }
    END {
      count = split(required, names, " ")
      for (i = 1; i <= count; i++) if (!present[names[i]]) exit 1
    }
  '
}
media_tools_available() (
  local ffmpeg_bin=$1 ffprobe_bin=$2 sample_dir
  # Cover animation, images, WAV and video, including WebM and MP4 rotation.
  "$ffmpeg_bin" -version >/dev/null 2>&1 && "$ffprobe_bin" -version >/dev/null 2>&1 &&
  has_components "$ffmpeg_bin" -demuxers lavfi apng gif image2pipe webp_pipe wav mov matroska webm srt &&
  has_components "$ffmpeg_bin" -muxers rawvideo wav mp4 matroska webm srt &&
  has_components "$ffmpeg_bin" -decoders apng gif png mjpeg webp mpeg4 vp8 aac opus pcm_s16le mov_text subrip &&
  has_components "$ffmpeg_bin" -encoders png rawvideo mpeg4 libvpx aac libopus pcm_s16le mov_text srt &&
  has_components "$ffmpeg_bin" -filters testsrc2 sine noise select scale setsar xstack volume transpose &&
  has_components "$ffprobe_bin" -demuxers gif image2pipe wav mov matroska webm &&
  has_components "$ffprobe_bin" -decoders gif png mjpeg mpeg4 vp8 aac opus pcm_s16le mov_text &&
  "$ffmpeg_bin" -hide_banner -h full | awk '/^-display_rotation([[:space:]]|\[|:)/ { found = 1 } END { exit !found }' ||
    return 1

  # Decode two RGB frames into APNG and probe a JPEG without forcing its input format.
  sample_dir=$(mktemp -d) || return 1
  trap 'rm -rf -- "$sample_dir"' EXIT
  head -c 24 /dev/zero |
    "$ffmpeg_bin" -v error -f rawvideo -pixel_format rgb24 -video_size 2x2 -framerate 4 -i pipe:0 \
      -f apng "$sample_dir/sample.apng" -frames:v 1 -c:v mjpeg -f image2pipe pipe:1 |
    "$ffprobe_bin" -v error -show_entries stream=width,height -of csv=p=0 pipe:0 |
    awk '$0 == "2,2" { found = 1 } END { exit !found }' &&
    test -s "$sample_dir/sample.apng"
)

select_path() {
  local media_bin
  # Keep the runner's Node and Git selection when publishing the media tools.
  media_bin=$(mktemp -d "$RUNNER_TEMP/qq-media-bin.XXXXXX")
  ln -s "$1/ffmpeg" "$1/ffprobe" "$media_bin/"
  printf '%s\n' "$media_bin" >> "$GITHUB_PATH"
  export PATH="$media_bin:$PATH"
}

report_tools() {
  printf 'source=%s\n' "$1" >> "$GITHUB_OUTPUT"
  printf 'Linux media tools selected from %s\n' "$1"
  ffmpeg -version | sed -n '1p'
  ffprobe -version | sed -n '1p'
}

. /etc/os-release
arch=$(dpkg --print-architecture)
version=n8.1.3-1018-g945159fc5b
build="ffmpeg-$version-linux64-gpl-8.1"
checksum=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da
archive="$RUNNER_TEMP/qq-media-cache/ffmpeg.tar.xz"

if [[ $1 == check ]]; then
  if media_tools_available ffmpeg ffprobe; then
    report_tools image
  elif [[ $ID-$VERSION_ID-$arch == ubuntu-26.04-amd64 ]]; then
    printf 'key=qq-media-%s-%s-%s-%s-%s-%s\n' \
      "${ImageOS:-linux}" "${ImageVersion:-local}" "$ID-$VERSION_ID" "$arch" "$version" "$checksum" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi
test "$1" = install

prebuilt_available() {
  if [[ ! -f $archive ]]; then
    echo 'Linux media package cache miss; fetching the pinned release.'
    mkdir -p "$(dirname "$archive")" || return 1
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 5 --max-time 25 --output "$archive.part" \
      "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/$build.tar.xz" || return 1
    mv "$archive.part" "$archive" || return 1
  else
    echo 'Linux media package restored; checking its digest.'
  fi
  if ! printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status; then
    echo 'Linux media package digest mismatch.'
    return 1
  fi
  # Extract only the two executables, which bundle the media libraries.
  prebuilt_bin=$(mktemp -d "$RUNNER_TEMP/qq-media-extract.XXXXXX") || return 1
  tar -xJf "$archive" -C "$prebuilt_bin" --strip-components=2 \
    "$build/bin/ffmpeg" "$build/bin/ffprobe" || return 1
  media_tools_available "$prebuilt_bin/ffmpeg" "$prebuilt_bin/ffprobe"
}

if [[ $ID-$VERSION_ID-$arch == ubuntu-26.04-amd64 ]] && prebuilt_available; then
  select_path "$prebuilt_bin"
  report_tools prebuilt
else
  echo 'No compatible verified Linux media package; installing through apt.'
  # Prefer the independent mirror so DNS failures do not delay every index.
  test -f /etc/apt/apt-mirrors.txt
  printf '%s\tpriority:%s\n' \
    https://mirrors.mit.edu/ubuntu/ 1 \
    https://archive.ubuntu.com/ubuntu/ 2 \
    https://security.ubuntu.com/ubuntu/ 3 | sudo tee /etc/apt/apt-mirrors.txt
  apt_options=(-o Acquire::Retries=1 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15)
  sudo apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update
  sudo apt-get "${apt_options[@]}" install -y --no-install-recommends ffmpeg
  if ! media_tools_available /usr/bin/ffmpeg /usr/bin/ffprobe; then
    echo '::error::The system FFmpeg and FFprobe do not support the media tests.'
    exit 1
  fi
  select_path /usr/bin
  report_tools apt
fi
