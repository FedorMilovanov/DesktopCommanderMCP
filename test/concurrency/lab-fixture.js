import fs from 'node:fs';

const [mode, value = '', target = '', delay = '250'] = process.argv.slice(2);
if (mode === 'hold') {
  console.log(`HOLD-${process.pid}`);
  setTimeout(() => { console.log(`DONE-${process.pid}`); }, Number(value));
} else if (mode === 'output') {
  const size = Number(value);
  for (let offset = 0; offset < size; offset += 16_384) process.stdout.write('x'.repeat(Math.min(16_384, size - offset)));
  process.stdout.write('\nOUTPUT-DONE\n');
} else if (mode === 'marker') {
  setTimeout(() => { fs.appendFileSync(target, `${value}\n`); console.log(`MARKER-${value}`); }, Number(delay));
} else {
  console.log('LAB-FIXTURE');
}
