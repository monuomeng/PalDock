// 把设置首页稿拼成一个自带样式和脚本的 HTML（监督线程要一个文件就能打开）。用法：node build-settings-home.mjs <输出文件>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = import.meta.dirname;
const read = (f) => readFileSync(join(dir, f), 'utf8');
const css = ['mock.css', 'v2.css', 'project.css', 'prompts.css', 'settings-home.css'].map(read).join('\n');
const js = ['shell.js', 'settings-home.js'].map(read).join('\n');
const html = `<!doctype html>
<html lang="zh-CN" data-dir="c">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>设置首页 v1</title>
<style>
${css}
</style>
</head>
<body>
<!-- 设置首页界面稿 v1（AU-07）。地址参数 state=before|preview|saved|confirm|testing|advanced|empty，theme=light|dark。 -->
<script>
${js}
</script>
</body>
</html>
`;
writeFileSync(process.argv[2], html);
console.log(process.argv[2], html.length);
