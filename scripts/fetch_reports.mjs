#!/usr/bin/env node
/**
 * fetch_reports.mjs
 * 从东方财富研报中心获取指定公司的研报列表并下载 PDF
 *
 * 改进：
 * - PDF 下载：指数退避重试（3次）+ 备用 URL 前缀
 * - 断点续传：跳过完整文件，重下不完整文件
 * - 分页容错：单页失败不中断整体流程
 * - 元数据扩展：评级标准化、营收预测、行业分类
 * - 原始数据备份：保存 reports_raw.json
 * - 进度反馈：stdout JSON 含 downloadStatus / progress
 * - 不做点评/深度分类，所有 PDF 存入同一目录
 *
 * Usage:
 *   node fetch_reports.mjs --code 600519 --begin 2024-01-01 --end 2024-06-30 --out ./output
 *
 * Output:
 *   - {out}/reports_meta.json        研报元数据列表（含下载状态）
 *   - {out}/reports_raw.json         东方财富 API 原始返回（完整字段）
 *   - {out}/{displayName}.pdf        研报 PDF（不分子目录）
 */

import { writeFileSync, mkdirSync, existsSync, statSync, unlinkSync } from "fs";
import { join } from "path";
import { parseArgs } from "util";

// ─── 解析命令行参数 ───────────────────────────────────────────
const { values } = parseArgs({
  options: {
    code: { type: "string" },
    begin: { type: "string" },
    end: { type: "string" },
    out: { type: "string", default: "./yanbao_output" },
  },
});

const { code, begin, end, out } = values;
if (!code || !begin || !end) {
  console.error(
    "Usage: node fetch_reports.mjs --code <股票代码> --begin <YYYY-MM-DD> --end <YYYY-MM-DD> [--out <输出目录>]"
  );
  process.exit(1);
}

const API_BASE = "https://reportapi.eastmoney.com/report/list";
const PDF_URLS = [
  (id) => `https://pdf.dfcfw.com/pdf/H3_${id}_1.pdf`,
  (id) => `https://pdf.dfcfw.com/pdf/H2_${id}_1.pdf`,
  (id) => `https://pdf.dfcfw.com/pdf/AP_${id}_1.pdf`,
];
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MIN_VALID_PDF_SIZE = 1024; // 小于 1KB 视为无效

// ─── 评级标准化映射 ───────────────────────────────────────────
const RATING_MAP = {
  "强推": "买入", "推荐": "增持", "强烈推荐": "买入",
  "买入": "买入", "增持": "增持", "持有": "持有", "中性": "持有",
  "谨慎": "减持", "减持": "减持", "卖出": "减持",
  "优于大市": "增持", "领先大市": "增持", "同步大市": "持有",
};

function mapRating(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (RATING_MAP[trimmed]) return RATING_MAP[trimmed];
  // 模糊匹配
  if (trimmed.includes("买入") || trimmed.includes("强推")) return "买入";
  if (trimmed.includes("增持") || trimmed.includes("推荐")) return "增持";
  if (trimmed.includes("持有") || trimmed.includes("中性")) return "持有";
  if (trimmed.includes("减持") || trimmed.includes("卖出")) return "减持";
  return trimmed; // 无法映射则保留原值
}

// ─── 工具函数 ─────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 文件名生成 ─────────────────────────────────────────────────
// 格式：{标题}_{机构名}_{YYMMDD}.pdf
function generateDisplayName(report) {
  const title = report.title || "未知标题";
  const org = report.orgSName || "未知机构";

  let dateStr = "未知日期";
  if (report.publishDate) {
    const d = new Date(report.publishDate);
    if (!isNaN(d.getTime())) {
      const yy = String(d.getFullYear()).slice(2);
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      dateStr = `${yy}${mm}${dd}`;
    }
  }

  const clean = (s) => s.replace(/[\/\\:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  return `${clean(title)}_${clean(org)}_${dateStr}.pdf`;
}

// ─── 获取全部研报列表（带分页容错） ─────────────────────────────
async function fetchAllReports(stockCode, beginTime, endTime) {
  const allReports = [];
  let pageNo = 1;
  let totalHits = 0;
  let partial = false;

  while (pageNo <= MAX_PAGES) {
    const params = new URLSearchParams({
      code: stockCode,
      qType: "0",
      beginTime,
      endTime,
      pageSize: String(PAGE_SIZE),
      pageNo: String(pageNo),
      industryCode: "*",
      industry: "*",
      rating: "*",
      ratingChange: "*",
      fields: "",
    });

    const url = `${API_BASE}?${params}`;
    console.error(`[fetch] page ${pageNo}: ${url}`);

    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`API request failed: ${resp.status}`);

      const data = await resp.json();
      if (pageNo === 1) {
        totalHits = data.hits || 0;
        console.error(`[fetch] total reports: ${totalHits}`);
      }

      if (!data.data || data.data.length === 0) break;

      allReports.push(...data.data);
      if (allReports.length >= totalHits) break;
    } catch (err) {
      console.error(`[warn] page ${pageNo} failed: ${err.message}`);
      partial = true;
      if (allReports.length > 0) {
        console.error(`[recover] continuing with ${allReports.length} reports from previous pages`);
        break;
      }
      // 第一页就失败，无法恢复
      throw err;
    }

    pageNo++;
    if (pageNo <= MAX_PAGES) await sleep(300); // 分页间隔，避免限流
  }

  return { reports: allReports, partial };
}

// ─── 下载单篇 PDF（带重试 + 备用 URL） ──────────────────────────
async function downloadPDF(infoCode, outDir, displayName, maxRetries = 3) {
  const filePath = join(outDir, displayName);

  // 断点续传：文件存在且有效则跳过
  if (existsSync(filePath)) {
    try {
      const stat = statSync(filePath);
      if (stat.size >= MIN_VALID_PDF_SIZE) {
        console.error(`[skip] ${displayName} already exists (${(stat.size / 1024).toFixed(0)} KB)`);
        return { path: filePath, status: "skipped" };
      }
      // 文件不完整，删除后重新下载
      console.error(`[re-download] ${displayName} is incomplete (${stat.size} bytes), removing`);
      unlinkSync(filePath);
    } catch (e) {
      // statSync 失败，尝试重新下载
    }
  }

  for (const urlFn of PDF_URLS) {
    const url = urlFn(infoCode);
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        console.error(`[download] ${url} (attempt ${attempt + 1}/${maxRetries})`);
        const resp = await fetch(url);
        if (!resp.ok) {
          console.error(`[warn] HTTP ${resp.status} for ${infoCode}`);
          continue; // 重试
        }

        const buffer = Buffer.from(await resp.arrayBuffer());
        if (buffer.length < MIN_VALID_PDF_SIZE) {
          console.error(`[warn] PDF too small (${buffer.length} bytes) for ${infoCode}`);
          continue; // 重试（可能是空响应或错误页）
        }

        writeFileSync(filePath, buffer);
        console.error(`[saved] ${filePath} (${(buffer.length / 1024).toFixed(0)} KB)`);
        return { path: filePath, status: "downloaded" };
      } catch (err) {
        console.error(`[warn] attempt ${attempt + 1} failed for ${infoCode}: ${err.message}`);
      }

      // 指数退避：1s → 2s → 4s
      if (attempt < maxRetries - 1) {
        await sleep(1000 * (2 ** attempt));
      }
    }
    // 当前 URL 全部重试失败，尝试下一个备用 URL
  }

  return { path: null, status: "failed" };
}

// ─── 主流程 ───────────────────────────────────────────────────
async function main() {
  mkdirSync(out, { recursive: true });

  // 1. 获取研报列表
  console.error(`\n=== 获取 ${code} 的研报 (${begin} ~ ${end}) ===\n`);
  const { reports, partial } = await fetchAllReports(code, begin, end);
  console.error(`\n[done] 共获取 ${reports.length} 篇研报${partial ? "（部分页面失败，结果不完整）" : ""}\n`);

  if (reports.length === 0) {
    console.error("未找到符合条件的研报");
    const meta = { code, begin, end, reports: [], partial, progress: { total: 0, downloaded: 0, failed: 0, skipped: 0, noPdf: 0 } };
    writeFileSync(join(out, "reports_meta.json"), JSON.stringify(meta, null, 2));
    console.log(JSON.stringify(meta, null, 2));
    return;
  }

  // 保存原始 API 数据
  const rawPath = join(out, "reports_raw.json");
  writeFileSync(
    rawPath,
    JSON.stringify({ code, begin, end, pages_fetched: partial ? "partial" : "complete", raw_data: reports }, null, 2)
  );
  console.error(`[done] raw data saved to ${rawPath}`);

  // 2. 逐个下载 PDF
  const results = [];
  let downloadedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let noPdfCount = 0;

  for (const report of reports) {
    const { infoCode, title, orgSName, publishDate } = report;
    const displayName = generateDisplayName(report);

    console.error(`\n--- ${orgSName} | ${publishDate?.slice(0, 10)} | ${title}`);

    let pdfResult = { path: null, status: "no_pdf" };
    if (report.attachType === "0" && report.attachSize > 0) {
      pdfResult = await downloadPDF(infoCode, out, displayName);
    } else {
      console.error(`[skip] no PDF available (attachType=${report.attachType})`);
    }

    if (pdfResult.status === "downloaded") downloadedCount++;
    else if (pdfResult.status === "skipped") skippedCount++;
    else if (pdfResult.status === "failed") failedCount++;
    else noPdfCount++;

    results.push({
      ...report,
      pdfPath: pdfResult.path,
      displayName: displayName,
      downloadStatus: pdfResult.status,
      ratingStandardized: mapRating(report.emRatingName),
      emRatingNameOriginal: report.emRatingName,
    });
  }

  // 3. 保存元数据
  const progress = {
    total: reports.length,
    downloaded: downloadedCount,
    failed: failedCount,
    skipped: skippedCount,
    noPdf: noPdfCount,
  };

  const metaPath = join(out, "reports_meta.json");
  const meta = {
    code, begin, end,
    count: results.length,
    partial,
    progress,
    reports: results,
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));

  console.error(`\n[done] metadata saved to ${metaPath}`);
  console.error(`[done] 下载: ${downloadedCount}, 跳过: ${skippedCount}, 失败: ${failedCount}, 无PDF: ${noPdfCount}`);

  // 4. 输出摘要到 stdout 供 Claude 读取
  const summary = results.map((r) => ({
    infoCode: r.infoCode,
    title: r.title,
    broker: r.orgSName,
    date: r.publishDate?.slice(0, 10),
    rating: r.ratingStandardized,
    ratingOriginal: r.emRatingNameOriginal,
    ratingChange:
      r.ratingChange === 3 ? "维持" : r.ratingChange === 2 ? "首次" : r.ratingChange === 1 ? "调升" : "调降",
    targetPrice: r.indvAimPriceT || null,
    eps: { thisYear: r.predictThisYearEps, nextYear: r.predictNextYearEps },
    pe: { thisYear: r.predictThisYearPe, nextYear: r.predictNextYearPe },
    revenue: { thisYear: r.predictThisYearRevenue, nextYear: r.predictNextYearRevenue },
    industryCode: r.industryCode || null,
    industryName: r.industryName || r.indvIndvName || null,
    researcher: r.researcher,
    hasPdf: !!r.pdfPath,
    downloadStatus: r.downloadStatus,
    displayName: r.displayName,
  }));

  console.log(JSON.stringify({ count: results.length, partial, progress, reports: summary }, null, 2));
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
