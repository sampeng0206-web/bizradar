#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

// 偵測 whsec_ 或 re_ 開頭、後接 20 個字元以上疑似密鑰字串
const SECRET_PATTERN = /(?:^|[^A-Za-z0-9_])(?:whsec_|re_)[^\s"'`<>]{20,}/;

function getStagedFiles() {
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'],
    { encoding: 'utf8' }
  );
  return out.split('\0').filter(Boolean);
}

function getStagedContent(filePath) {
  try {
    return execFileSync('git', ['show', `:${filePath}`], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function main() {
  const files = getStagedFiles();
  const findings = [];

  for (const filePath of files) {
    const content = getStagedContent(filePath);
    if (!content || content.includes('\0')) continue; // 略過二進位檔

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (SECRET_PATTERN.test(lines[i])) {
        findings.push({ filePath, line: i + 1 });
      }
    }
  }

  if (findings.length > 0) {
    console.error('\n[pre-commit 檢查失敗] 偵測到疑似密鑰字串（whsec_ 或 re_ 開頭且後接 20 字元以上），已阻擋此次 commit：');
    for (const f of findings) {
      console.error(`  - ${f.filePath}:${f.line}`);
    }
    console.error('請改用說明文字或移至 Cloudflare Worker Secret / .dev.vars（不納入 Git）後再試。\n');
    process.exit(1);
  }
}

main();
