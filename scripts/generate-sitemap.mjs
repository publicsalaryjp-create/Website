#!/usr/bin/env node
// 公開ページを走査して sitemap.xml を自動生成するスクリプト。
// column/ 配下に記事(html)を追加・削除するだけで sitemap.xml に反映される。
//
// 対象ファイルは git 管理下のもの(git ls-tree)から取得する。
// 作業ディレクトリの未コミットファイルを拾ってしまうと、実際にはデプロイ
// されていないページが sitemap.xml に混入するため。
import { statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const BASE_URL = 'https://www.koumuin-kyuyo.com';

// column/ 配下でも記事ページとして扱わないファイル
const EXCLUDED_COLUMN_FILES = new Set(['article-template.html']);

function listTrackedHtmlFiles(dir) {
  const output = execFileSync(
    'git',
    ['ls-tree', '-r', 'HEAD', '--name-only', '--', dir],
    { cwd: ROOT, encoding: 'utf8' }
  );
  return output
    .split('\n')
    .filter(Boolean)
    .filter((path) => path.endsWith('.html'))
    .filter((path) => dir === '.' ? !path.includes('/') : true)
    .sort();
}

function lastmodFor(relativePath) {
  try {
    const date = execFileSync(
      'git',
      ['log', '-1', '--format=%cd', '--date=format:%Y-%m-%d', '--', relativePath],
      { cwd: ROOT, encoding: 'utf8' }
    ).trim();
    if (date) return date;
  } catch {
    // git 情報が取得できない環境ではファイルの更新日時にフォールバック
  }
  const mtime = statSync(join(ROOT, relativePath)).mtime;
  return mtime.toISOString().slice(0, 10);
}

function buildUrlList() {
  const urls = [];

  // ルート直下のページ
  for (const relativePath of listTrackedHtmlFiles('.')) {
    const urlPath = relativePath === 'index.html' ? '/' : `/${relativePath}`;
    urls.push({ urlPath, relativePath });
  }

  // 勤勉手当・成績率ページ
  urls.push({
    urlPath: '/kinben-seisekiritsu/',
    relativePath: 'kinben-seisekiritsu/index.html',
  });

  // コラム一覧・各記事
  for (const relativePath of listTrackedHtmlFiles('column')) {
    const file = relativePath.slice('column/'.length);
    if (EXCLUDED_COLUMN_FILES.has(file)) continue;
    const urlPath = file === 'index.html' ? '/column/' : `/column/${file}`;
    urls.push({ urlPath, relativePath });
  }

  return urls;
}

function escapeXml(value) {
  return value.replace(/&/g, '&amp;');
}

function generateSitemap() {
  const urls = buildUrlList();

  const body = urls
    .map(({ urlPath, relativePath }) => {
      const loc = escapeXml(`${BASE_URL}${urlPath}`);
      const lastmod = lastmodFor(relativePath);
      return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;

  writeFileSync(join(ROOT, 'sitemap.xml'), xml, 'utf8');
  console.log(`sitemap.xml を生成しました (${urls.length} 件のURL)`);
  for (const { urlPath } of urls) console.log(`  - ${BASE_URL}${urlPath}`);
}

generateSitemap();
