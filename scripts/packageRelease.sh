#!/usr/bin/env bash
# 릴리스 ZIP 두 개를 만든다(.github/workflows/release.yml, tests/packageRelease.test.mjs).
# 사용: scripts/packageRelease.sh <이름> — 저장소 최상위에서 실행한다(dist/, LICENSE, mcp/sbp-mcp.mjs를 읽는다).
# - out/<이름>.zip: 압축해제 설치용(<이름>/ 폴더 + LICENSE + mcp/ 다리)
# - out/<이름>-webstore.zip: 웹 스토어용(dist 내용을 ZIP 최상위에, LICENSE만 더함)
# dist에 들어간 고지문(LICENSE.kordoc·NOTICE.kordoc 등, #333)은 두 ZIP 모두에 그대로 실린다.
set -euo pipefail
name="${1:?사용: scripts/packageRelease.sh <이름>}"

case "$name" in */* | . | ..) echo "이름에 /를 쓸 수 없습니다: $name" >&2; exit 2 ;; esac
# 같은 이름으로 다시 만들 때 지난 결과(지운 파일)가 남지 않게 새로 만든다.
rm -rf "out/$name" "out/$name.zip" "out/$name-webstore.zip"
mkdir -p "out/$name"
cp -R dist/. "out/$name/"
cp LICENSE "out/$name/LICENSE"
# MCP 다리(#140): AI 도구에 등록해 쓰는 Node 프로그램(확장이 불러오지 않는다).
mkdir -p "out/$name/mcp"
cp mcp/sbp-mcp.mjs "out/$name/mcp/sbp-mcp.mjs"
# 소스 맵은 받는 사람에게 필요 없어 뺀다.
(cd out && zip -qr "$name.zip" "$name" -x "*.map")
# 웹 스토어용: dist 내용을 ZIP 최상위에(manifest.json이 루트), LICENSE만 더한다.
store="out/$name-webstore.zip"
(cd dist && zip -qr "../$store" . -x "*.map")
zip -qj "$store" LICENSE
