import { readFileSync } from 'node:fs';
const r = await fetch('{{SERVICE}}/notice', { method: 'POST', body: readFileSync('notice.txt', 'utf8') });
console.log(r.status);
