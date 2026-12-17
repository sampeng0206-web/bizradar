#!/usr/bin/env node
/**
 * 自動下載政府資料開放平臺（經濟部商工登記）公司／商業設立登記清冊（月份）CSV 至 data/raw/
 *
 * 用法：
 *   node scripts/fetch-gov-csv.mjs --months=3   # 取得政府目前已公布的最新 3 個月（預設）
 *   node scripts/fetch-gov-csv.mjs --months=1   # 僅下載最新 1 個月（每月 14 日後更新用）
 *   node scripts/fetch-gov-csv.mjs --months=3 --force  # 強制重新下載
 *
 * 資料來源：
 *   - 6047 公司設立登記清冊（月份）：https://data.gov.tw/dataset/6047
 *   - 6668 商業設立登記清冊（月份）：https://data.gov.tw/dataset/6668
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const DATASETS = [
  { id: '6047', prefix: 'company', label: '公司設立登記清冊' },
  { id: '6668', prefix: 'business', label: '商業設立登記清冊' },
];

function parseArgs(argv) {
  let months = 3;
  let force = false;
  for (const arg of argv) {
    if (arg.startsWith('--months=')) {
      const n = Number(arg.split('=')[1]);
      if (Number.isInteger(n) && n >= 1 && n <= 24) months = n;
    } else if (arg === '--force') {
      force = true;
    }
  }
  return { months, force };
}

function extractYmKey(text) {
  const s = String(text || '');
  // 支援西元年月 (2026年10月、2026-10、202610) — 注意先匹配 1[0-2] 再匹配 0?[1-9]
  const adMatch = /(20\d{2})\s*[\-_/年]?\s*(1[0-2]|0?[1-9])\s*月?/.exec(s);
  if (adMatch) {
    return `${adMatch[1]}-${String(Number(adMatch[2])).padStart(2, '0')}`;
  }
  // 支援民國年月 (e.g. 115年10月、11510、114年12月)
  const rocMatch = /(1\d{2})\s*[年\-_/]?\s*(1[0-2]|0?[1-9])\s*月?/.exec(s);
  if (rocMatch) {
    const year = Number(rocMatch[1]) + 1911;
    const month = String(Number(rocMatch[2])).padStart(2, '0');
    return `${year}-${month}`;
  }
  return '0000-00';
}

async function fetchDatasetResources(datasetId) {
  const apiUrl = `https://data.gov.tw/api/v2/rest/dataset/${datasetId}`;
  const resp = await fetch(apiUrl, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'BizRadar-Fetcher/1.0',
    },
  });
  if (!resp.ok) {
    throw new Error(`無法取得資料集 ${datasetId} 清單 (HTTP ${resp.status})`);
  }
  const json = await resp.json();
  const dists = json?.result?.distribution || [];
  const csvResources = dists
    .filter((d) => {
      const fmt = String(d.resourceFormat || '').toUpperCase();
      const desc = String(d.resourceDescription || '');
      const url = String(d.resourceDownloadUrl || '');
      return (
        url.startsWith('http') &&
        (fmt.includes('CSV') || desc.toUpperCase().includes('CSV') || url.toLowerCase().includes('.csv'))
      );
    })
    .map((d) => {
      const desc = String(d.resourceDescription || '').trim();
      const ym = extractYmKey(desc);
      return {
        resourceId: String(d.resourceID || ''),
        description: desc,
        ym,
        downloadUrl: String(d.resourceDownloadUrl || '').trim(),
      };
    });

  // 依年月由新到舊排序
  csvResources.sort((a, b) => b.ym.localeCompare(a.ym));
  return csvResources;
}

async function downloadFile(url, destPath) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'BizRadar-Fetcher/1.0' },
  });
  if (!resp.ok) {
    throw new Error(`下載失敗 (HTTP ${resp.status}): ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  await fs.writeFile(destPath, buf);
  return buf.length;
}

async function main() {
  const { months, force } = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(process.cwd(), 'data', 'raw');
  await fs.mkdir(outDir, { recursive: true });

  console.log(`📡 準備下載經濟部新設企業清冊（最近 ${months} 個月）至 ${outDir}`);

  let downloaded = 0;
  let skipped = 0;

  for (const ds of DATASETS) {
    console.log(`\n🔍 查詢資料集 ${ds.id}（${ds.label}）...`);
    const resources = await fetchDatasetResources(ds.id);
    if (resources.length === 0) {
      console.warn(`⚠️ 資料集 ${ds.id} 未找到 CSV 資源`);
      continue;
    }

    const targets = resources.slice(0, months);
    console.log(`   找到 ${resources.length} 份 CSV，本次處理最新 ${targets.length} 份：`);

    for (const r of targets) {
      const safeName = `${ds.prefix}_${ds.id}_${r.ym !== '0000-00' ? r.ym : r.resourceId}.csv`;
      const destPath = path.join(outDir, safeName);

      if (!force) {
        try {
          const stat = await fs.stat(destPath);
          if (stat.size > 0) {
            console.log(`   ⏭️ 已存在略過：${safeName} (${(stat.size / 1024).toFixed(1)} KB)`);
            skipped++;
            continue;
          }
        } catch {
          // 檔案不存在，繼續下載
        }
      }

      process.stdout.write(`   ⬇️ 下載 ${safeName}（${r.description}）... `);
      try {
        const bytes = await downloadFile(r.downloadUrl, destPath);
        console.log(`完成 (${(bytes / 1024).toFixed(1)} KB)`);
        downloaded++;
      } catch (err) {
        console.log(`失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  console.log(
    `\n✅ 下載完成！新下載 ${downloaded} 檔，略過已存在 ${skipped} 檔。\n` +
      `👉 請開啟商機雷達 PWA「匯入」頁，選擇 data/raw/ 中的最新 3 個月 CSV 或點擊「一鍵同步最新月份」匯入。`
  );
}

main().catch((err) => {
  console.error('❌ 執行失敗：', err);
  process.exit(1);
});
