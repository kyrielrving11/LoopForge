import { read, test } from './freight-tests.ts';
import { notices } from './freight.ts';
const { notice, prices } = read(process.cwd());
const result = await test(prices, notice.batch, true);
console.log(JSON.stringify({ final: notice.final, result }));
if (!notice.final || notice.batch !== notices.length || !result.ok) process.exitCode = 1;
