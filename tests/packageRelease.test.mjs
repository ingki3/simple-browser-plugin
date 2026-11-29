// 릴리스 ZIP 두 개(scripts/packageRelease.sh)에 kordoc 고지문이 들어가는지(#333).
// 가짜 dist로 실제 스크립트를 돌려 ZIP 목록을 본다. dist에 고지문이 있는지는 CI·릴리스의 scripts/checkManifest.mjs가 본다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("scripts/packageRelease.sh");
const hasZip = ["zip", "unzip"].every((bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0);

function entries(zip) {
  const r = spawnSync("unzip", ["-Z1", zip], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\n").filter(Boolean);
}

test("두 릴리스 ZIP 모두 LICENSE.kordoc·NOTICE.kordoc을 담는다", { skip: !hasZip && "zip/unzip 없음" }, () => {
  const root = mkdtempSync(join(tmpdir(), "sbp-pack-"));
  try {
    mkdirSync(join(root, "dist/assets"), { recursive: true });
    mkdirSync(join(root, "mcp"));
    writeFileSync(join(root, "dist/manifest.json"), "{}");
    writeFileSync(join(root, "dist/assets/a.js"), "");
    writeFileSync(join(root, "dist/assets/a.js.map"), "");
    writeFileSync(join(root, "dist/LICENSE.kordoc"), "MIT");
    writeFileSync(join(root, "dist/NOTICE.kordoc"), "kordoc");
    writeFileSync(join(root, "LICENSE"), "MIT");
    writeFileSync(join(root, "mcp/sbp-mcp.mjs"), "");
    const r = spawnSync("bash", [SCRIPT, "pkg-v9.9.9"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);

    const install = entries(join(root, "out/pkg-v9.9.9.zip"));
    for (const f of ["manifest.json", "LICENSE", "LICENSE.kordoc", "NOTICE.kordoc", "mcp/sbp-mcp.mjs"]) {
      assert.ok(install.includes(`pkg-v9.9.9/${f}`), `설치용 ZIP에 ${f}가 없습니다: ${install.join(", ")}`);
    }
    const store = entries(join(root, "out/pkg-v9.9.9-webstore.zip"));
    for (const f of ["manifest.json", "LICENSE", "LICENSE.kordoc", "NOTICE.kordoc"]) {
      assert.ok(store.includes(f), `웹 스토어 ZIP 최상위에 ${f}가 없습니다: ${store.join(", ")}`);
    }
    assert.ok(!store.some((f) => f.startsWith("mcp/")), "웹 스토어 ZIP에 mcp/가 있으면 안 된다");
    assert.ok(![...install, ...store].some((f) => f.endsWith(".map")), "소스 맵은 빠진다");

    // 같은 이름으로 다시 만들면 지난 빌드에만 있던 파일이 남지 않는다.
    rmSync(join(root, "dist/assets/a.js"));
    const again = spawnSync("bash", [SCRIPT, "pkg-v9.9.9"], { cwd: root, encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    assert.ok(!entries(join(root, "out/pkg-v9.9.9.zip")).includes("pkg-v9.9.9/assets/a.js"), "설치용 ZIP에 지난 파일이 남음");
    assert.ok(!entries(join(root, "out/pkg-v9.9.9-webstore.zip")).includes("assets/a.js"), "웹 스토어 ZIP에 지난 파일이 남음");
    assert.ok(entries(join(root, "out/pkg-v9.9.9-webstore.zip")).includes("LICENSE.kordoc"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("릴리스 워크플로는 이 스크립트로 ZIP을 만들고 두 ZIP을 모두 checkManifest로 검사한다", () => {
  const wf = readFileSync(".github/workflows/release.yml", "utf8");
  assert.match(wf, /bash scripts\/packageRelease\.sh "\$name"/);
  assert.match(wf, /checkManifest\.mjs "\$check\/\$ZIP_DIR"/, "설치용 ZIP 검사");
  assert.match(wf, /unzip -q "\$STORE_ZIP"[\s\S]*checkManifest\.mjs "\$check"/, "웹 스토어 ZIP 검사");
});
