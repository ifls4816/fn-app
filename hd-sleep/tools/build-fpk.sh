#!/bin/bash
# 构建 fnhdsleep FPK（Linux / fnOS）。
# 用法：FNPACK=/path/to/fnpack bash tools/build-fpk.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="${ROOT}/build/fpk"
FNPACK="${FNPACK:-fnpack}"

rm -rf "${STAGE}"
mkdir -p "${STAGE}"

for item in manifest ICON.PNG ICON_256.PNG app cmd config wizard; do
  cp -a "${ROOT}/${item}" "${STAGE}/${item}"
done
chmod 755 "${STAGE}"/cmd/*

cd "${STAGE}"
"${FNPACK}" build --nosign

echo
echo "FPK 已生成：${STAGE}/fnhdsleep.fpk"
